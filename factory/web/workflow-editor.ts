// workflow-editor.js, the dashboard's script right after workflow-view.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-editor.ts into dist/web/: the Workflow page's editor of
// a workspace's overlay (workflows/<ws>.yaml in the settings folder), opened by the page's Edit
// where api/workflows says can_edit_overlay. The source is a text area of the overlay as saved
// (GET api/workspaces/<ws>/workflow-overlay; without a file, the starter the read gives, else
// ED_STARTER, diffed against nothing), with a unified diff against the saved text, and the draft's preview: the same rail,
// details panel and YAML the page draws (workflow-view.js wfPanes), from the one projection its
// check answered (POST .../workflow-overlay/validate, sent when the editor opens and ED_CHECK_MS
// after the last edit). While a check is due or under way, and while the draft is refused, the
// preview says it appears once the draft passes its checks and Save is off; an answer to a draft edited since, to another workspace or to an editor closed or
// opened again since is dropped. Each workspace's draft stays in memory while the dashboard is open.
// Save (POST .../workflow-overlay with the digest of the version read) adopts the text sent, the
// digest and the projection it answers; a file changed since it was read keeps the draft and offers
// Reload, Save off until then; an answer that did not arrive leaves Save off until Reload too. Reload and Cancel of a draft
// with changes confirm in place, as the dashboard's other destructive buttons do (ARM_MS in core.js,
// no browser confirm()): the first click arms, a second within ARM_MS discards the draft. Save tells
// no other page; each sees the overlay at its next read. The source, the diff and every string of
// the answers are set as text. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

// The text a workspace without an overlay starts from when its read gives no starter.
const ED_STARTER = 'schema_version: 1\nextends: classic\n';
// The quiet time after an edit before the draft is checked.
const ED_CHECK_MS = 300;
// The buttons that discard a draft with changes, each with its title while it can arm.
const ED_ARMED_TITLES: Readonly<Record<EdArmable, string>> = {
  reload: 'Discards your changes and reads the saved file again. Click twice.',
  cancel: 'Discards your changes and closes the editor. Click twice.',
};

type EdArmable = 'reload' | 'cancel';
type EdCheck = { valid: true; projection: WfShown } | { valid: false; diagnostic: WorkflowOverlayDiagnostic };

// A workspace's draft: the text as saved (null: no file) and its digest, the text it started from
// without a file, the draft's text, how many edits it had, its check (null while one is due or under
// way) or why the check failed, whether a Save is under way, the last Save's outcome, a conflict (the
// file changed since it was read) and an uncertain Save (no answer: Reload first).
interface EdDraft {
  saved: string | null;
  sha256: string | null;
  starter: string;
  text: string;
  edits: number;
  check: EdCheck | null;
  checkError: string | null;
  saving: boolean;
  outcome: { level: 'ok' | 'error' | 'warn'; text: string } | null;
  conflict: boolean;
  uncertain: boolean;
}

// The editor: open or not, the workspace edited, the editor's instance (each open, workspace
// change, close and page left makes a new one), the read of the saved file under way and its error,
// the drafts by workspace, the check's timer, the button armed and its timer, and the text area,
// kept across draws so the caret and the focus stay.
const ed: {
  open: boolean;
  workspace: string | null;
  instance: number;
  loading: boolean;
  loadError: string | null;
  drafts: Map<string, EdDraft>;
  timer: ReturnType<typeof setTimeout> | null;
  armed: EdArmable | null;
  armTimer: ReturnType<typeof setTimeout> | null;
  source: HTMLTextAreaElement | null;
} = { open: false, workspace: null, instance: 0, loading: false, loadError: null, drafts: new Map(), timer: null, armed: null, armTimer: null, source: null };

const overlayPath = (workspace: string): string => `api/workspaces/${encodeURIComponent(workspace)}/workflow-overlay`;
const edDraft = (): EdDraft | undefined => (ed.workspace === null ? undefined : ed.drafts.get(ed.workspace));
const edDirty = (draft: EdDraft): boolean => draft.text !== (draft.saved ?? draft.starter);
const edShownNow = (workspace: string): boolean => ed.open && ed.workspace === workspace && ui.screen === 'workflow';

function workflowEditorOpen(): boolean {
  return ed.open && ui.screen === 'workflow';
}

// The draft's projection, the one the panes draw; null while its check is due, under way or refused.
function workflowEditorProjection(): WfShown | null {
  const check = edDraft()?.check;
  return check !== undefined && check !== null && check.valid ? check.projection : null;
}

function workflowEditorTitle(): string {
  const draft = edDraft();
  const name = ed.workspace ?? '';
  return `${name} · editing workflows/${name}.yaml${draft === undefined ? '' : draft.saved === null ? ' · no saved file yet' : ''}${draft !== undefined && edDirty(draft) ? ' · unsaved changes' : ''}`;
}

function edStopTimer(): void {
  clearTimeout(ed.timer ?? undefined);
  ed.timer = null;
}

function edArm(which: EdArmable | null): void {
  clearTimeout(ed.armTimer ?? undefined);
  ed.armed = which;
  ed.armTimer = which === null ? null : setTimeout(() => {
    ed.armTimer = null;
    ed.armed = null;
    edRefresh();
  }, ARM_MS);
}

// A new instance of the editor: answers to the old one are dropped.
function edRenew(): void {
  ed.instance += 1;
  edStopTimer();
  edArm(null);
}

// Edit: the workspace's draft, or its overlay read when it has none, then checked.
function openWorkflowEditor(workspace: string): void {
  ed.open = true;
  ed.workspace = workspace;
  edRenew();
  edBegin();
}

// The editor shows the workspace now chosen (the page's picker), its own draft kept.
function switchWorkflowEditor(workspace: string): void {
  if (!ed.open || ed.workspace === workspace) {
    return;
  }
  ed.workspace = workspace;
  edRenew();
  edBegin();
}

// The page left: the editor closes; the drafts stay.
function leaveWorkflowEditor(): void {
  if (ed.open) {
    ed.open = false;
    edRenew();
  }
}

function closeWorkflowEditor(): void {
  ed.open = false;
  edRenew();
  // The page reads the workflow again: a Save shows there.
  void loadWorkflowView();
}

function edBegin(): void {
  ed.loadError = null;
  if (ed.workspace !== null && ed.drafts.has(ed.workspace)) {
    ed.loading = false;
    edDraw(true);
    void edCheck();
    return;
  }
  void edLoad();
}

// Reads the saved overlay into a new draft of the workspace, then checks it.
async function edLoad(): Promise<void> {
  const workspace = ed.workspace;
  const instance = ed.instance;
  if (workspace === null) {
    return;
  }
  ed.loading = true;
  ed.loadError = null;
  edDraw();
  let found: WorkflowOverlaySource;
  try {
    found = payload<WorkflowOverlaySource>(await getText(overlayPath(workspace)));
  } catch (error) {
    if (instance === ed.instance && edShownNow(workspace)) {
      ed.loading = false;
      ed.loadError = errorMessage(error);
      edDraw();
    }
    return;
  }
  if (instance !== ed.instance || !edShownNow(workspace)) {
    return;
  }
  const starter = found.starter ?? ED_STARTER;
  ed.drafts.set(workspace, {
    saved: found.content, sha256: found.sha256, starter, text: found.content ?? starter, edits: 0, check: null, checkError: null, saving: false, outcome: null, conflict: false, uncertain: false,
  });
  ed.loading = false;
  edDraw(true);
  void edCheck();
}

// Checks the draft as it is now; the answer counts only for this draft, unedited, in this editor.
async function edCheck(): Promise<void> {
  edStopTimer();
  const workspace = ed.workspace;
  const draft = edDraft();
  if (workspace === null || draft === undefined) {
    return;
  }
  const instance = ed.instance;
  const edits = draft.edits;
  draft.check = null;
  draft.checkError = null;
  edRefresh();
  let answer: WorkflowOverlayPreview | undefined;
  let failure = '';
  try {
    answer = (await post(`${overlayPath(workspace)}/validate`, { content: draft.text })) as WorkflowOverlayPreview;
  } catch (error) {
    failure = error instanceof ActionError ? error.message : errorMessage(error);
  }
  if (instance !== ed.instance || ed.workspace !== workspace || ed.drafts.get(workspace) !== draft || draft.edits !== edits) {
    return;
  }
  if (answer !== undefined) {
    draft.check = answer;
  } else {
    draft.checkError = failure;
  }
  edRefresh();
}

function edInput(): void {
  const draft = edDraft();
  if (draft === undefined || ed.source === null) {
    return;
  }
  draft.text = ed.source.value;
  draft.edits += 1;
  draft.check = null;
  draft.checkError = null;
  if (draft.outcome?.level === 'ok') {
    draft.outcome = null;
  }
  edArm(null);
  edStopTimer();
  ed.timer = setTimeout(() => {
    ed.timer = null;
    void edCheck();
  }, ED_CHECK_MS);
  edRefresh();
}

// Save is on for a draft that passes its checks, with something to save, no Save under way, and
// neither a conflict nor an uncertain Save (each waits for Reload).
const edCanSave = (draft: EdDraft): boolean => draft.check !== null && draft.check.valid && !draft.saving && !draft.uncertain && !draft.conflict && (draft.saved === null || edDirty(draft));

// Save: the text sent, over the digest read. The outcome is the draft's, whichever workspace is shown.
async function edSave(): Promise<void> {
  const workspace = ed.workspace;
  const draft = edDraft();
  if (workspace === null || draft === undefined || !edCanSave(draft)) {
    return;
  }
  const content = draft.text;
  const edits = draft.edits;
  draft.saving = true;
  draft.outcome = null;
  edArm(null);
  edRefresh();
  try {
    const saved = (await post(overlayPath(workspace), { content, sha256: draft.sha256 })) as WorkflowOverlaySaved;
    draft.saved = content;
    draft.sha256 = saved.sha256;
    draft.conflict = false;
    if (draft.edits === edits) {
      draft.check = { valid: true, projection: saved.projection };
    }
    draft.outcome = { level: 'ok', text: `Saved workflows/${workspace}.yaml.` };
  } catch (error) {
    if (error instanceof ActionError && error.code === 'overlay_changed') {
      draft.conflict = true;
      draft.outcome = { level: 'error', text: 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.' };
    } else if (error instanceof ActionError) {
      draft.outcome = { level: 'error', text: `Not saved: ${error.message}` };
    } else {
      draft.uncertain = true;
      draft.outcome = { level: 'warn', text: `The answer did not arrive (${errorMessage(error)}): the file may or may not be saved. Reload to read it before saving again.` };
    }
  }
  draft.saving = false;
  if (edShownNow(workspace)) {
    edRefresh();
  }
}

// Reload: nothing while the draft's Save is under way; a draft with changes arms first; then the
// saved file is read again.
function edReload(): void {
  const draft = edDraft();
  if (draft?.saving === true) {
    return;
  }
  if (draft !== undefined && edDirty(draft) && ed.armed !== 'reload') {
    edArm('reload');
    edRefresh();
    return;
  }
  if (ed.workspace !== null) {
    ed.drafts.delete(ed.workspace);
  }
  edRenew();
  void edLoad();
}

// Cancel: nothing while the draft's Save is under way; a draft with changes arms first; then the
// draft is dropped and the editor closes.
function edCancel(): void {
  const draft = edDraft();
  if (draft?.saving === true) {
    return;
  }
  if (draft !== undefined && edDirty(draft) && ed.armed !== 'cancel') {
    edArm('cancel');
    edRefresh();
    return;
  }
  if (ed.workspace !== null) {
    ed.drafts.delete(ed.workspace);
  }
  closeWorkflowEditor();
}

// The text area, made once and kept, its value set from the draft.
function edSource(): HTMLTextAreaElement {
  if (ed.source === null) {
    const area = el('textarea', 'we-source');
    area.id = 'we-source';
    area.dataset.wf = 'source';
    area.setAttribute('spellcheck', 'false');
    area.setAttribute('autocomplete', 'off');
    area.setAttribute('rows', '18');
    area.addEventListener('input', edInput);
    ed.source = area;
  }
  return ed.source;
}

// The editor's part of the page body: the source, the diff, the status with Save, Reload and
// Cancel, and the panes; filled by edFill.
function workflowEditorBody(): HTMLElement {
  const wrap = el('div', 'we');
  const draft = edDraft();
  if (ed.loading || draft === undefined) {
    const card = el('div', 'card2');
    card.append(el('p', ed.loadError === null ? 'muted fs13' : 'err-text fs13', ed.loadError === null ? 'Reading the workflow file…' : `The workflow file could not be read (${ed.loadError}).`));
    if (!ed.loading) {
      card.append(edButtons(undefined));
    }
    wrap.append(card);
    return wrap;
  }
  const source = edSource();
  if (source.value !== draft.text) {
    source.value = draft.text;
  }
  const label = el('label', 'we-label', `workflows/${ed.workspace ?? ''}.yaml`);
  label.setAttribute('for', 'we-source');
  const top = el('div', 'we-top');
  const sourcePane = el('section', 'we-src');
  sourcePane.setAttribute('aria-label', 'Source');
  sourcePane.append(label, source);
  const diffPane = el('section', 'we-diffpane');
  diffPane.setAttribute('aria-label', 'Diff');
  diffPane.append(el('h3', '', 'Diff'), el('div', 'we-diff'));
  top.append(sourcePane, diffPane);
  const bar = el('div', 'we-bar');
  const status = el('p', 'we-status fs13');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  bar.append(status, el('div', 'we-actions'));
  const panes = el('div', 'we-panes');
  wrap.append(top, bar, panes);
  edFill(wrap, draft);
  return wrap;
}

// Save, Reload and Cancel, each armed as ed.armed says; all three off while a Save is under way.
function edButtons(draft: EdDraft | undefined): HTMLElement {
  const actions = el('div', 'we-actions');
  const save = button('btn primary', draft?.saving === true ? 'Saving…' : 'Save', { wf: 'save' });
  save.disabled = draft === undefined || !edCanSave(draft);
  save.addEventListener('click', () => void edSave());
  const armedButton = (which: EdArmable, text: string, run: () => void): HTMLButtonElement => {
    const node = button(`btn${draft?.conflict === true && which === 'reload' ? ' primary' : ''}`, ed.armed === which ? 'Click again to discard' : text, { wf: which });
    if (draft !== undefined && edDirty(draft)) {
      node.setAttribute('title', ED_ARMED_TITLES[which]);
    }
    if (ed.armed === which) {
      node.classList.add('primary');
    }
    // A Save under way settles first: its outcome is the draft's, which neither may drop meanwhile.
    node.disabled = draft?.saving === true;
    node.addEventListener('click', run);
    return node;
  };
  actions.append(save, armedButton('reload', 'Reload', edReload), armedButton('cancel', 'Cancel', edCancel));
  return actions;
}

// The status line: the Save under way or its outcome, else the check's state.
function edStatus(draft: EdDraft): { level: string; text: string } {
  if (draft.saving) {
    return { level: 'muted', text: 'Saving…' };
  }
  if (draft.outcome !== null && draft.outcome.level !== 'ok') {
    return { level: draft.outcome.level === 'warn' ? 'we-warn' : 'err-text', text: draft.outcome.text };
  }
  if (draft.checkError !== null) {
    return { level: 'err-text', text: `The draft could not be checked (${draft.checkError}).` };
  }
  if (draft.check === null) {
    return { level: 'muted', text: 'Checking the draft…' };
  }
  if (!draft.check.valid) {
    const { diagnostic } = draft.check;
    const at = diagnostic.line === undefined ? '' : ` (line ${diagnostic.line}${diagnostic.column === undefined ? '' : `, column ${diagnostic.column}`})`;
    return { level: 'err-text', text: `The draft does not pass its checks${at}: ${diagnostic.message}` };
  }
  if (draft.outcome !== null) {
    return { level: 'we-ok', text: draft.outcome.text };
  }
  return { level: 'muted', text: edDirty(draft) ? 'The draft passes its checks; it is not saved yet.' : 'The draft passes its checks.' };
}

// The parts that follow the draft: the diff, the status, the buttons and the panes.
function edFill(wrap: HTMLElement, draft: EdDraft): void {
  wrap.querySelector('.we-diff')?.replaceChildren(textDiffHtml(draft.saved ?? '', draft.text));
  const status = wrap.querySelector<HTMLElement>('.we-status');
  if (status !== null) {
    const { level, text } = edStatus(draft);
    status.className = `we-status fs13 ${level}`;
    status.textContent = text;
  }
  wrap.querySelector('.we-actions')?.replaceWith(edButtons(draft));
  const panes = wrap.querySelector<HTMLElement>('.we-panes');
  if (panes !== null) {
    const shown = workflowEditorProjection();
    panes.replaceChildren(...(shown !== null ? wfPanes(shown) : [el('p', 'muted fs13', 'The workflow preview appears once the draft passes its checks.')]));
  }
}

// The whole page drawn again (the text area kept); with focus, the focus goes to the source.
function edDraw(focus = false): void {
  if (ui.screen !== 'workflow') {
    return;
  }
  renderWorkflow();
  if (focus && ed.source !== null && ed.source.parentNode !== null) {
    ed.source.focus();
  }
}

// The parts that follow the draft drawn again in place; the source and the focus on it stay.
function edRefresh(): void {
  if (!workflowEditorOpen()) {
    return;
  }
  const page = byId('workflow');
  const wrap = page.querySelector<HTMLElement>('.we');
  const draft = edDraft();
  if (wrap === null || draft === undefined || wrap.querySelector('.we-src') === null) {
    edDraw();
    return;
  }
  const active = document.activeElement;
  const focused = active !== null && active !== ed.source && wrap.contains(active) && hasDataset(active) ? active.dataset?.wf : undefined;
  edFill(wrap, draft);
  const t2 = page.querySelector<HTMLElement>('.jhead .t2');
  t2?.replaceChildren(el('span', '', workflowEditorTitle()));
  wfSync();
  if (focused !== undefined) {
    [...wrap.querySelectorAll<HTMLElement>('[data-wf]')].find((node) => node.dataset.wf === focused)?.focus();
  }
}
