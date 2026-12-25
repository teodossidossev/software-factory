// workflow-editor.js, the dashboard's script right after workflow-view.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-editor.ts into dist/web/: the Workflow page's editor of
// a workspace's overlay (workflows/<ws>.yaml in the settings folder), or, as if it were one more
// workspace's, of the settings all of them share (workflows/_shared.yaml), opened by the page's Edit
// where api/workflows says can_edit_overlay. The source is a text area of the overlay as saved
// (GET api/workspaces/<ws>/workflow-overlay; without a file, the starter the read gives, else
// ED_STARTER, diffed against nothing), with a unified diff against the saved text, and the draft's preview: the same rail,
// details panel and YAML the page draws (workflow-view.js wfPanes), from the one projection its
// check answered (POST .../workflow-overlay/validate, sent when the editor opens and ED_CHECK_MS
// after the last edit). While a check is due or under way, and while the draft is refused, the
// preview says it appears once the draft passes its checks and Save is off; until the page has read
// the workspace, the preview waits for that too; an answer to a draft edited since, to another
// workspace or to an editor closed or opened again since is dropped, but that the saved text's own
// still says what a draft is compared with. Each workspace's draft stays in memory while the dashboard is open,
// but one that is only the text to start from is read again (edIsStarter).
// Save (POST .../workflow-overlay with the digest of the version read) adopts the text sent, the
// digest and the projection it answers, and says "Saved" while the draft is that text; a file changed since it was read keeps the draft and offers
// Reload, Save off until then; an answer that did not arrive leaves Save off until Reload too. Reload and Cancel of a draft
// with changes confirm in place, as the dashboard's other destructive buttons do (ARM_MS in core.js,
// no browser confirm()): the first click arms, a second within ARM_MS discards the draft. Save tells
// no other page; each sees the overlay at its next read. In this one, an entry shown meanwhile that goes
// by the file saved is read again where it stands (edFollow); until that is drawn Save waits there (edHeld),
// and a workspace's text to start from takes no edit (edStarterHeld). The source, the diff and every string of
// the answers are set as text.
//
// The steps show the same draft (workflow-form.js): ed.workspace is then the workspace they show and
// its draft is checked, saved and discarded by the functions here, whichever of the two views is
// open; each draws itself (edRefresh). "Back to the steps" closes the editor and keeps a draft that
// passes its checks. A classic script, loaded in order with defer, sharing the page's globals with
// the others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// The text a workspace without an overlay starts from when its read gives no starter.
const ED_STARTER = 'schema_version: 1\nextends: classic\n';
// The quiet time after an edit before the draft is checked.
const ED_CHECK_MS = 300;
// How long each answer of the Workflow page may take; then it counts as not arrived.
const ED_WAIT_MS = 60_000;
// The file the editor and the form change: its name, and how a value names it as its source, a
// workspace's own or the one that all share.
const ED_TARGET = { get source(): 'overlay' | 'shared' { return wpAll() ? 'shared' : 'overlay'; }, file: (workspace: string): string => `workflows/${workspace}.yaml` };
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
// file changed since it was read) and an uncertain Save (no answer: Reload first). base: the saved
// file's projection, by the last check of its text, Save or read of the page; null before one.
// reread: that was a read of the page, which may have found another text in the file than saved, so
// no check of the draft replaces it. outdated: the shared settings were saved since the starter was
// read, so a draft that is that text again after an edit is read anew.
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
  base: WfShown | null;
  reread: boolean;
  outdated: boolean;
}

// The editor: open or not, the workspace edited (while it is closed, the one the steps show), the
// editor's instance (each open, workspace change, close, page left and read of the steps makes a new
// one), the read of the saved file under way and its error, the drafts by workspace, the check's
// timer, the button armed and its timer, and the text area, kept across draws so the caret and the
// focus stay.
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
const edShownNow = (workspace: string): boolean => ed.workspace === workspace && ui.screen === 'workflow';

// A draft of the overlay as it was read, without a change yet.
function edNewDraft(found: WorkflowOverlaySource): EdDraft {
  const starter = found.starter ?? ED_STARTER;
  return { saved: found.content, sha256: found.sha256, starter, text: found.content ?? starter, edits: 0, check: null, checkError: null, saving: false, outcome: null, conflict: false, uncertain: false, base: null, reread: false, outdated: false };
}

// An answer, or after ED_WAIT_MS the error that none came.
function edAnswer<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ED_WAIT_MS / 1000} s`)), ED_WAIT_MS);
  });
  return Promise.race([request, late]).finally(() => clearTimeout(timer));
}

function workflowEditorOpen(): boolean {
  return ed.open && ui.screen === 'workflow';
}

// The draft's projection, the one the panes draw; null while its check is due, under way or refused,
// and until the page's read of this workspace gave its engine and Codex's values (wf.known), without
// which the panes would say those of the workspace before it.
function workflowEditorProjection(): WfShown | null {
  const check = edDraft()?.check;
  return check?.valid === true && wf.known === ed.workspace ? check.projection : null;
}

// What stands in the panes' place while there is no projection to draw: why, and what brings it.
function edNoPreview(draft: EdDraft): HTMLElement {
  if (draft.check?.valid !== true) {
    return el('p', 'muted fs13', 'The workflow preview appears once the draft passes its checks.');
  }
  return wf.error === null ? el('p', 'muted fs13', `The workflow preview appears once the ${wpAll() ? '' : 'workspace\'s '}settings are read.`)
    : wfRetryCard(el('p', 'err-text fs13', `The ${wpAll() ? '' : 'workspace\'s '}settings could not be read (${wf.error}). The preview needs them.`));
}

function workflowEditorTitle(): string {
  const draft = edDraft();
  const name = ed.workspace ?? '';
  return `${name === WP_ALL ? 'All workspaces' : name} · editing ${ED_TARGET.file(name)}${draft === undefined ? '' : draft.saved === null ? ' · no saved file yet' : ''}${draft !== undefined && edDirty(draft) ? ' · unsaved changes' : ''}`;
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

// A new instance of the editor: answers to the old one are dropped (but edCheck's for the base).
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
  fmDrop();
  edBegin();
  void edFollow();
}

// The editor shows the workspace now chosen (the page's picker), its own draft kept.
function switchWorkflowEditor(workspace: string): void {
  if (!ed.open || ed.workspace === workspace) {
    return;
  }
  ed.workspace = workspace;
  edRenew();
  // The entry's draft is read or checked now, and the page's part read (wfChoose).
  wf.stale = null;
  edBegin();
}

// The page left: the editor closes; the drafts stay.
function leaveWorkflowEditor(): void {
  ed.open = false;
  edRenew();
  fmDrop();
}

// The draft dropped and the steps shown as the page reads them again (a Save shows there); an open
// editor closes.
function edDiscard(): void {
  edForget();
  ed.open = false;
  edRenew();
  fmDrop();
  void loadWorkflowView();
}

function edForget(): void {
  if (ed.workspace !== null) {
    ed.drafts.delete(ed.workspace);
  }
}

// Back to the steps, for a draft that passes its checks: the steps show it; without unsaved changes
// the editor closes as Cancel does.
function edToSteps(): void {
  const draft = edDraft();
  if (draft === undefined || !edChecked(draft)) {
    return;
  }
  if (!edDirty(draft)) {
    edCancel();
    return;
  }
  ed.open = false;
  edRenew();
  renderWorkflow();
  const page = byId('workflow');
  (page.querySelector<HTMLElement>('[data-wf="edit"]') ?? page.querySelector<HTMLElement>('[data-back]'))?.focus();
}

// The page read the saved files again: the draft of that workspace, with changes or not and in the
// editor too, is compared with the values just read, so that what someone else changed meanwhile is
// none of its changes. drafts: those there were when that read began; one begun since read the file
// later.
function edPageRead(selection: WorkflowViewSelection | null, drafts: ReadonlySet<EdDraft>): void {
  if (selection?.state !== 'ok') {
    return;
  }
  const draft = ed.drafts.get(selection.workspace);
  if (draft !== undefined && drafts.has(draft)) {
    draft.base = selection;
    draft.reread = true;
  }
}

// The steps take over the draft of the workspace just read (null: none). Whether it is to be checked
// again (edCheck): its unsaved changes show once they passed, and a draft whose Save is under way may
// have unsaved changes by the Save's answer, being another text than the one sent.
function edShowSteps(workspace: string | null): boolean {
  ed.workspace = workspace;
  edRenew();
  const draft = edDraft();
  if (draft === undefined || !(edDirty(draft) || draft.saving)) {
    return false;
  }
  draft.check = null;
  draft.checkError = null;
  return true;
}

// A draft that is still the text a workspace without a file starts from: nothing of the person's is in
// it, and which text that is changes with the first shared settings file.
const edIsStarter = (draft: EdDraft | undefined): boolean => draft !== undefined && draft.saved === null && !edDirty(draft) && !draft.saving && !draft.conflict && !draft.uncertain;

function edBegin(): void {
  ed.loadError = null;
  if (edIsStarter(edDraft())) {
    edForget();
  }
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
    found = payload<WorkflowOverlaySource>(await edAnswer(getText(overlayPath(workspace))));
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
  ed.drafts.set(workspace, edNewDraft(found));
  ed.loading = false;
  edDraw(true);
  void edCheck();
}

// Checks the draft as it is now; the answer is the draft's check only for this draft, unedited, in
// this editor. It says which steps there are, so a step that is wanted opens then (wfArrive). The
// answer about the saved text gives the draft's base also when it comes later than that.
async function edCheck(): Promise<void> {
  edStopTimer();
  const workspace = ed.workspace;
  const draft = edDraft();
  if (workspace === null || draft === undefined) {
    return;
  }
  const instance = ed.instance;
  const { edits, text: content } = draft;
  draft.check = null;
  draft.checkError = null;
  edRefresh();
  let answer: WorkflowOverlayPreview | undefined;
  let failure = '';
  try {
    answer = (await edAnswer(post(`${overlayPath(workspace)}/validate`, { content }))) as WorkflowOverlayPreview;
  } catch (error) {
    failure = error instanceof ActionError ? error.message : errorMessage(error);
  }
  // Not over what the page read later, when the file may have had another text.
  const base = answer?.valid === true && content === (draft.saved ?? draft.starter) && !draft.reread ? answer.projection : null;
  if (base !== null) {
    draft.base = base;
  }
  if (instance !== ed.instance || ed.workspace !== workspace || ed.drafts.get(workspace) !== draft || draft.edits !== edits) {
    // The draft where it shows is compared with those values now; its own check stays as it is.
    if (base !== null && edShownNow(workspace) && ed.drafts.get(workspace) === draft) {
      edRefresh();
    }
    return;
  }
  if (answer !== undefined) {
    draft.check = answer;
  } else if (draft.check === null) {
    // Else a Save of this text answered meanwhile, with its projection.
    draft.checkError = failure;
  }
  edArrive();
}

// The page drawn with what the draft's check answered: the step that is wanted opens (pending: once a
// later check is there), and the focus that waits goes to it.
function edArrive(pending = false): void {
  const opened = wfArrive(pending);
  edRefresh();
  if (opened !== null) {
    wfStepButton(opened)?.scrollIntoView({ block: 'nearest' });
  }
  fmReturn();
}

function edInput(): void {
  const draft = edDraft();
  if (draft === undefined || ed.source === null) {
    return;
  }
  if (edStarterHeld(draft)) {
    // An input that was under way as the field became read-only.
    ed.source.value = draft.text;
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
    if (draft.outdated && edIsStarter(draft)) {
      edAgain();
    } else {
      void edCheck();
    }
  }, ED_CHECK_MS);
  edRefresh();
}

// A draft that passes its checks, with no Save under way.
const edChecked = (draft: EdDraft): boolean => draft.check !== null && draft.check.valid && !draft.saving;
// Such a draft with something to save and neither a conflict nor an uncertain Save (each waits for
// Reload).
const edSavable = (draft: EdDraft): boolean => edChecked(draft) && !draft.uncertain && !draft.conflict && (draft.saved === null || edDirty(draft));
// Save is on for such a draft while nothing makes it wait (edHeld).
const edCanSave = (draft: EdDraft): boolean => edSavable(draft) && edHeld() === null;

// Whether an entry goes by what a Save of that other one writes: one of the two is what all workspaces
// share. An entry that the page does not know yet (null) may.
const edGoesBy = (shown: string | null, saved: string): boolean => shown !== saved && (shown === null || shown === WP_ALL || saved === WP_ALL);

// Why Save waits at the entry shown, and with it any edit of a workspace's starter (edStarterHeld): the Save of
// another entry that it goes by is under way, or is done and what shows is from before it (wf.stale).
// null: it does not wait.
function edHeld(): string | null {
  const saving = [...ed.drafts].find(([workspace, draft]) => draft.saving && edGoesBy(wf.workspace, workspace));
  return saving !== undefined ? `Waiting for the Save of ${ED_TARGET.file(saving[0])}.` : wf.stale !== null ? 'Reading the settings files again after another Save.' : null;
}

// The text to start from takes no edit in a workspace while the shared settings file, by which it goes,
// may be another one: it is read anew then (edFollow), and an edit would keep the one from before.
const edStarterHeld = (draft: EdDraft | undefined): boolean => !wpAll() && edIsStarter(draft) && edHeld() !== null;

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
    const saved = (await edAnswer(post(overlayPath(workspace), { content, sha256: draft.sha256 }))) as WorkflowOverlaySaved;
    draft.saved = content;
    draft.sha256 = saved.sha256;
    draft.base = saved.projection;
    draft.reread = false;
    draft.conflict = false;
    if (draft.edits === edits) {
      draft.check = { valid: true, projection: saved.projection };
      draft.checkError = null;
    }
    // A draft edited meanwhile to another text is not saved: its check says so.
    draft.outcome = edDirty(draft) ? null : { level: 'ok', text: `Saved ${ED_TARGET.file(workspace)}.` };
    fmSaved(workspace, draft, saved.projection);
    edWrote(workspace);
  } catch (error) {
    if (error instanceof ActionError && error.code === 'overlay_changed') {
      draft.conflict = true;
      draft.outcome = { level: 'error', text: 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.' };
    } else if (error instanceof ActionError) {
      draft.outcome = { level: 'error', text: `Not saved: ${error.message}` };
    } else {
      draft.uncertain = true;
      edWrote(workspace);
      draft.outcome = { level: 'warn', text: `The answer did not arrive (${errorMessage(error)}): the file may or may not be saved. Reload to read it before saving again.` };
    }
  }
  draft.saving = false;
  if (!edShownNow(workspace)) {
    wpUnsaved();
  }
  if (edShownNow(workspace) || edGoesBy(wf.workspace, workspace)) {
    // Of another entry too: what waited for this Save goes on, or says what it waits for now.
    edRefresh();
  }
  void edFollow();
}

// A Save wrote that entry's file, or may have: the entry shown is read again where it goes by it, and
// after one of the shared settings the drafts without a file began from a text of before.
function edWrote(workspace: string): void {
  if (workspace === WP_ALL) {
    for (const [name, draft] of ed.drafts) {
      draft.outdated ||= name !== WP_ALL && draft.saved === null;
    }
  }
  if (edGoesBy(wf.workspace, workspace)) {
    wf.stale = 'due';
  }
}

// The entry shown read again where a Save of another one changed a file that it goes by (edWrote): the
// shared settings under a workspace, or a workspace's own values beside the shared ones. The draft that
// shows is checked again and stays as it is, but a starter in the open editor is read anew before that.
// Until all answers are there the page stays as it is drawn, and then the focus, the scroll and what is
// open stay too; an editor still reading its file starts that again. Save waits until they are drawn
// (edHeld), and a workspace's starter takes no edit (edStarterHeld). While a read of the page, a choice
// or a Save is under way it waits: each asks here again at its end. Answers from before a later read,
// choice or Save are dropped, and where one did not come the page is read as after Retry and then the
// editor's draft (edAgain), each of which says so when it fails too.
async function edFollow(): Promise<void> {
  if (wf.stale !== 'due' || ui.screen !== 'workflow' || wf.loading || fmWaits()) {
    return;
  }
  const { workspace, selection, load } = wf;
  if (workspace === null || selection === null) {
    // The page's read failed: Retry makes the next one, but checks no draft of the open editor.
    wf.stale = null;
    edAgain();
    return;
  }
  wf.stale = 'reading';
  if (ed.loading) {
    edAgain();
  }
  wf.follow += 1;
  const { follow } = wf;
  // Whether this is still the read that what is drawn waits for.
  const current = (): boolean => wf.stale === 'reading' && follow === wf.follow && ui.screen === 'workflow';
  const drafts = new Set(ed.drafts.values());
  const draft = ed.open ? edDraft() : fmDraft();
  const edits = draft?.edits;
  // The draft to check: the one that shows, or the starter as it is now in its place.
  const checked = async (): Promise<{ to: EdDraft; check: WorkflowOverlayPreview } | null> => {
    const to = edIsStarter(draft) ? edNewDraft(payload<WorkflowOverlaySource>(await edAnswer(getText(overlayPath(workspace))))) : draft;
    return to === undefined ? null : { to, check: (await edAnswer(post(`${overlayPath(workspace)}/validate`, { content: to.text }))) as WorkflowOverlayPreview };
  };
  let answers: [WorkflowViewPayload, Awaited<ReturnType<typeof checked>>] | null = null;
  try {
    answers = await Promise.all([edAnswer(getText(wfPath(workspace))).then(payload<WorkflowViewPayload>), checked()]);
  } catch { // a request refused, cut or too late: all are made again below, where a failure is said
  }
  if (!current()) {
    return;
  }
  if (load !== wf.load || fmWaits() || wf.selection !== selection) {
    wf.stale = 'due';
    void edFollow();
    return;
  }
  if (answers === null) {
    // The read first: the step that is open stays open while the draft's check from before is there.
    await loadWorkflowView();
    if (current()) {
      wf.stale = null;
      edAgain();
    }
    return;
  }
  wf.stale = null;
  const [data, found] = answers;
  if (found !== null && edDraft() === draft && (found.to === draft ? draft.edits === edits : edIsStarter(draft))) {
    // An older check still under way says nothing any more.
    ed.instance += 1;
    found.to.check = found.check;
    found.to.checkError = null;
    ed.drafts.set(workspace, found.to);
    drafts.add(found.to);
  }
  wfTake(data, drafts);
  edArrive((ed.open ? edDraft() : fmDraft())?.check === null);
}

// The open editor's draft checked again; read again where that is still under way or it is a starter.
function edAgain(): void {
  if (!ed.open || ui.screen !== 'workflow') {
    return;
  }
  if (ed.loading || edIsStarter(edDraft())) {
    edForget();
    edRenew();
    void edLoad();
  } else {
    void edCheck();
  }
}

// Reload: nothing while the draft's Save is under way; a draft with changes arms first; then the
// saved file is read again, by the page itself while the steps show.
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
  if (!ed.open) {
    edDiscard();
    return;
  }
  edForget();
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
  edDiscard();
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

// The editor's part of the page body: the source, the diff, the status with the
// buttons (edButtons) and what runs after a Save, and the panes; filled by edFill.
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
  const label = el('label', 'we-label', ED_TARGET.file(ed.workspace ?? ''));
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
  bar.append(status, el('div', 'we-actions'), el('p', 'we-runs muted fs12', FM_RUNS));
  const panes = el('div', 'we-panes');
  wrap.append(top, bar, panes);
  edFill(wrap, draft);
  return wrap;
}

function edSaveButton(draft: EdDraft | undefined, run: () => void): HTMLButtonElement {
  const save = button('btn primary', draft?.saving === true ? 'Saving…' : 'Save', { wf: 'save' });
  save.disabled = draft === undefined || !edCanSave(draft);
  save.addEventListener('click', run);
  return save;
}

// A button that discards the draft, armed as ed.armed says; title: what it does.
function edArmedButton(draft: EdDraft | undefined, which: EdArmable, text: string, run: () => void, title = ED_ARMED_TITLES[which]): HTMLButtonElement {
  const node = button(`btn${draft?.conflict === true && which === 'reload' ? ' primary' : ''}`, ed.armed === which ? 'Click again to discard' : text, { wf: which });
  if (draft !== undefined && edDirty(draft)) {
    node.setAttribute('title', title);
  }
  if (ed.armed === which) {
    node.classList.add('primary');
  }
  // A Save under way settles first: its outcome is the draft's, which neither may drop meanwhile.
  node.disabled = draft?.saving === true;
  node.addEventListener('click', run);
  return node;
}

// Save, Reload, Cancel and Back to the steps; all off while a Save is under way.
function edButtons(draft: EdDraft | undefined): HTMLElement {
  const actions = el('div', 'we-actions');
  const steps = button('btn', 'Back to the steps', { wf: 'steps' });
  steps.setAttribute('title', 'Shows the draft in the steps, once it passes its checks. It stays unsaved.');
  steps.disabled = draft === undefined || !edChecked(draft);
  steps.addEventListener('click', edToSteps);
  actions.append(edSaveButton(draft, () => void edSave()), edArmedButton(draft, 'reload', 'Reload', edReload), edArmedButton(draft, 'cancel', 'Cancel', edCancel), steps);
  return actions;
}

// The status line: the Save under way, else what the draft waits for (edHeld), else the last Save's
// outcome or the check's state.
function edStatus(draft: EdDraft): { level: string; text: string } {
  if (draft.saving) {
    return { level: 'muted', text: 'Saving…' };
  }
  const held = edSavable(draft) || edStarterHeld(draft) ? edHeld() : null;
  if (held !== null) {
    return { level: 'muted', text: held };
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

// The parts that follow the draft: the source where it has another text, the diff, the status, the
// buttons and the panes.
function edFill(wrap: HTMLElement, draft: EdDraft): void {
  const source = edSource();
  if (source.value !== draft.text) {
    source.value = draft.text;
  }
  source.readOnly = edStarterHeld(draft);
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
    panes.replaceChildren(...(shown !== null ? wfPanes(shown) : [edNoPreview(draft)]));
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

// The parts that follow the draft drawn again in place, scrolled as they were, the source and the
// focus kept. While the editor is closed, the steps instead.
function edRefresh(): void {
  if (!workflowEditorOpen()) {
    fmDraw();
    return;
  }
  const page = byId('workflow');
  const wrap = page.querySelector<HTMLElement>('.we');
  const draft = edDraft();
  if (wrap === null || draft === undefined || wrap.querySelector('.we-src') === null) {
    edDraw();
    return;
  }
  const scrollBack = fmScrolled();
  const focused = document.activeElement === ed.source ? null : wfFocus();
  edFill(wrap, draft);
  const t2 = page.querySelector<HTMLElement>('.jhead .t2');
  t2?.replaceChildren(el('span', '', workflowEditorTitle()));
  wfSync();
  if (focused !== null) {
    wfRefocus(focused);
  }
  scrollBack();
}
