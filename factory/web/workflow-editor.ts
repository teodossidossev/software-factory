// workflow-editor.js, the dashboard's script right after workflow-view.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-editor.ts into dist/web/: the text of a workspace's
// workflow file (workflows/<ws>.yaml in the settings folder), or, as if it were one more workspace's,
// of the settings all of them share (workflows/_shared.yaml), as the views of the Workflow page change
// it: the steps and the comparison by their form (workflow-form.js), the YAML by its field (workflow-yaml.js). It has
// nothing to draw of its own.
//
// Each workspace has one draft (EdDraft), in memory while the dashboard is open: the file as it was
// read (GET api/workspaces/<ws>/workflow-overlay, with its check; without a file the text to start
// from), the text now, and that text's check (POST .../workflow-overlay/validate, sent ED_CHECK_MS
// after the last key typed). An answer to a text changed since, to another workspace or to a page left
// since is dropped, but that the saved text's own still says what a draft is compared with. A draft
// without unsaved changes is read again whenever the YAML view opens.
//
// Save (POST .../workflow-overlay) sends the text that was checked with the digest of the version
// read, and adopts the digest and the projection it answers. From then until its answer the draft
// takes no edit, so that the answer is about the text there is; the page and the draft can be left. Asked
// for while a check or a read is due or under way it waits for that (ed.queued) and writes only a text
// that passed; with an error it writes nothing. A file changed since it was read keeps the draft and
// offers Reload, Save off until then; an answer that did not arrive, or that is not one for this
// workspace (wfSaved), leaves Save off until Reload too.
// Reload of a draft with changes confirms in place, as the dashboard's other destructive buttons do
// (ARM_MS in core.js, no browser confirm()). "Undo all" goes back to the saved text at once, and
// "Bring them back" undoes that (ed.undone). Save tells no other page; each sees the file at its next
// read. In this one, an entry shown meanwhile that goes by the file saved is read again where it stands
// (edFollow), and a workspace's text to start from takes no edit until then; nor does any text without
// unsaved changes after a read of its file that failed, until Retry read it (edTextHeld). Every string
// of the answers is set as text. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

// The quiet time after an edit before the draft is checked.
const ED_CHECK_MS = 300;
// How long each answer of the Workflow page may take; then it counts as not arrived.
const ED_WAIT_MS = 60_000;
// The file the page changes: its name, and how a value names it as its source, a workspace's own or
// the one that all share.
const ED_TARGET = { get source(): 'overlay' | 'shared' { return wpAll() ? 'shared' : 'overlay'; }, file: (workspace: string): string => `workflows/${workspace}.yaml` };

type EdCheck = WorkflowOverlayPreview;

// A workspace's draft: the text as saved (null: no file) and its digest, the text it started from
// without a file, the draft's text, how many edits it had, its check (null while one is due or under
// way) or why the check failed, whether a Save is under way, the last Save's outcome, a conflict (the
// file changed since it was read), an uncertain Save (no answer that can be used: Reload first) and whether a Save was
// asked for while the text has an error (refused). seen: the last projection a check of the draft
// passed with, and failed: what the last check refused, null after one that passed; the YAML view's
// panel shows the one or the other while the next check is under way. was: the check of the saved text,
// null before one. base: the saved
// file's projection, by the last check of its text, Save or read of the page; null before one.
// reread: that was a read of the page, which may have found another text in the file than saved, so
// no check of the draft replaces it. outdated: the shared settings were saved since the starter was
// read, so a draft that is that text again after an edit is read anew. unread: why the last read of the
// file for this text, then without unsaved changes, failed; null: none did (edTextHeld).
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
  refused: boolean;
  seen: WfShown | null;
  failed: WorkflowOverlayDiagnostic | null;
  was: EdCheck | null;
  base: WfShown | null;
  reread: boolean;
  outdated: boolean;
  unread: string | null;
}

// What "Bring them back" needs: the workspace, the text undone, and what the draft knew of the file it
// was based on, so that a file changed since is a conflict of its Save as before.
type EdUndone = { workspace: string } & Pick<EdDraft, 'text' | 'saved' | 'sha256' | 'starter' | 'was' | 'base' | 'reread' | 'outdated'>;
// What "Bring it back" needs after a step was removed (workflow-step.js): the workspace, the step's ID and
// name, the text before and after, and why it was not brought back (null: not tried, or taken). It stays
// through a Save, and through what reads the page or the file again.
type EdGone = { workspace: string; id: string; name: string; before: string; after: string; refused: string | null };

// The workspace whose draft shows, the instance of its reads and checks (each read of the page, file
// read, workspace change, page left and read after another entry's Save makes a new one), whether a read of the file is
// under way, the error of one without a text that shows (else EdDraft's unread), the drafts by workspace, the check's timer, the number of the newest check, how many Saves of a settings file have ended that wrote it or may have (edWrote), whether Reload is armed and its timer, the draft whose
// Save waits for its check, the changes undone last, and the step removed last.
const ed: {
  workspace: string | null;
  instance: number;
  loading: boolean;
  loadError: string | null;
  drafts: Map<string, EdDraft>;
  timer: ReturnType<typeof setTimeout> | null;
  checks: number;
  saves: number;
  armed: boolean;
  armTimer: ReturnType<typeof setTimeout> | null;
  queued: EdDraft | null;
  undone: EdUndone | null;
  gone: EdGone | null;
} = { workspace: null, instance: 0, loading: false, loadError: null, drafts: new Map(), timer: null, checks: 0, saves: 0, armed: false, armTimer: null, queued: null, undone: null, gone: null };

const overlayPath = (workspace: string): string => `api/workspaces/${encodeURIComponent(workspace)}/workflow-overlay`;
const edDraft = (): EdDraft | undefined => (ed.workspace === null ? undefined : ed.drafts.get(ed.workspace));
const edClean = (draft: Pick<EdDraft, 'saved' | 'starter'>): string => draft.saved ?? draft.starter;
const edEdited = (draft: EdDraft): boolean => draft.text !== edClean(draft);
// Whether the draft does not know what the file has now: only Reload leads on.
const edLost = (draft: EdDraft): boolean => draft.conflict || draft.uncertain;
// Unsaved changes: another text than the saved one, or, after a conflict or a Save without an answer, any
// until Reload: the file has another text than the draft began with, or may have.
const edDirty = (draft: EdDraft): boolean => edEdited(draft) || edLost(draft);
const edShownNow =(workspace: string): boolean => ed.workspace === workspace && ui.screen === 'workflow';
// Whether the page shows the file as text for somebody who may change it.
const edOpen = (): boolean => ui.screen === 'workflow' && wf.view === 'yaml' && wf.canEdit;
// Whether any workspace has unsaved changes (job-screens.js onBeforeUnload).
const workflowUnsaved = (): boolean => [...ed.drafts.values()].some(edDirty);

// The check of the text to start from: no such file takes part in what is in force, so the projection
// says so (the server's counts the text as one).
const edStarted = <T extends EdCheck | null>(check: T): T => (check?.valid !== true ? check : { ...check, projection: { ...check.projection, [wpAll() ? 'shared' : 'overlay']: false } });

// A draft of the file as it was read, without a change yet, with the check that came along.
function edNewDraft(found: WorkflowOverlaySource): EdDraft {
  const check = found.content === null ? edStarted(found.check) : found.check;
  const projection = check?.valid === true ? check.projection : null;
  const starter = found.starter ?? '';
  return {
    saved: found.content, sha256: found.sha256, starter, text: found.content ?? starter, edits: 0, check, checkError: null, saving: false, outcome: null, conflict: false, uncertain: false, refused: false,
    seen: projection, failed: check?.valid === false ? check.diagnostic : null, was: check, base: projection, reread: false, outdated: false, unread: null,
  };
}

// An answer, or after ED_WAIT_MS the error that none came.
function edAnswer<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ED_WAIT_MS / 1000} s`)), ED_WAIT_MS);
  });
  return Promise.race([request, late]).finally(() => clearTimeout(timer));
}

// The words for no answer, and for one that arrived and was thrown out (wfCheck, wfSaved).
const edNoAnswer = (arrived: boolean, error: unknown): string => `The answer ${arrived ? 'cannot be used' : 'did not arrive'} (${errorMessage(error)})`;

function edStopTimer(): void {
  clearTimeout(ed.timer ?? undefined);
  ed.timer = null;
}

function edArm(on: boolean): void {
  clearTimeout(ed.armTimer ?? undefined);
  ed.armed = on;
  ed.armTimer = !on ? null : setTimeout(() => {
    ed.armTimer = null;
    ed.armed = false;
    fmDraw();
  }, ARM_MS);
}

// A new instance: answers to the old one are dropped (but edCheck's for the base).
function edRenew(): void {
  ed.instance += 1;
  ed.loading = false;
  ed.loadError = null;
  edStopTimer();
  edArm(false);
}

// The draft left for that of another workspace, or for another page (null): it stays in memory, a Save
// that waits, what was undone, a step removed and "New step" do not.
function edLeave(workspace: string | null): void {
  ed.workspace = workspace;
  ed.queued = null;
  ed.undone = null;
  ed.gone = null;
  wsClose();
  edRenew();
  fmDrop();
}

// The page read the saved files again: the draft of that workspace, with changes or not, is compared
// with the values just read, so that what someone else changed meanwhile is none of its changes.
// drafts: those there were when that read began; one begun since read the file later.
function edPageRead(selection: WorkflowViewSelection | null, drafts: ReadonlySet<EdDraft>): void {
  if (selection?.state !== 'ok') {
    return;
  }
  const draft = ed.drafts.get(selection.workspace);
  if (draft !== undefined && !drafts.has(draft)) {
    return;
  }
  // What was undone last too, also while the YAML view reads the file and there is no draft.
  const undone = ed.undone?.workspace === selection.workspace ? ed.undone : null;
  for (const known of [draft, undone]) {
    if (known != null) {
      known.base = selection;
      known.reread = true;
    }
  }
}

// The page takes over the draft of the workspace just read (null: none). What is to follow: 'check'
// for unsaved changes, which show once they passed; 'read' for the file of a view that shows it,
// without unsaved changes; null: nothing.
function edShow(workspace: string | null): 'check' | 'read' | null {
  ed.workspace = workspace;
  edRenew();
  const draft = edDraft();
  if (draft === undefined || !edDirty(draft)) {
    return edOpen() && workspace !== null ? 'read' : null;
  }
  draft.check = null;
  draft.checkError = null;
  draft.refused = false;
  return 'check';
}

// A draft that is still the text a workspace without a file starts from: nothing of the person's is in
// it, and which text that is changes with the first shared settings file.
const edIsStarter = (draft: EdDraft | undefined): draft is EdDraft => draft !== undefined && draft.saved === null && !edDirty(draft);
// Such a text from before a Save of the shared settings: today's is read in its place (edLoad), at once
// where the YAML view shows it.
const edStarterOld = (draft: EdDraft | undefined): boolean => edIsStarter(draft) && draft.outdated;

// Reads the file into a new draft of the workspace shown, in place of one without unsaved changes. The
// view says that it is read until the answer, and shows the text anew; keep: the text that shows stays
// until then, its cursor too, and stays also when the read fails. A failed read is always said, with
// Retry, and such a text takes no edit until one succeeded (edTextHeld); but not where the person
// changed the text while it was read: a Save of that finds a newer file by itself.
async function edLoad(keep = false): Promise<void> {
  const { workspace } = ed;
  if (workspace === null) {
    return;
  }
  edRenew();
  const { instance } = ed;
  const before = keep ? edDraft() : undefined;
  const edits = before?.edits;
  ed.loading = true;
  if (before === undefined) {
    ed.drafts.delete(workspace);
    yamlOpening();
  }
  if (before === undefined || before.unread !== null) {
    // Scrolled as it was: the steps may show by now, and the read be made again for them (edFollow).
    fmDraw();
  }
  let found: WorkflowOverlaySource;
  try {
    found = wfSource(await edAnswer(getText(overlayPath(workspace))), workspace);
  } catch (error) {
    if (instance === ed.instance && edShownNow(workspace)) {
      ed.loading = false;
      const shown = edDraft();
      if (shown === undefined) {
        ed.loadError = errorMessage(error);
      } else if (!edDirty(shown)) {
        shown.unread = errorMessage(error);
      }
      fmDraw();
      if (before?.check === null && before.edits === edits) {
        // The check that this read stopped; a text changed meanwhile has its own, due or under way.
        void edCheck();
      }
      fmReturn();
    }
    return;
  }
  if (instance !== ed.instance || !edShownNow(workspace)) {
    return;
  }
  ed.loading = false;
  // Not over what was typed or chosen meanwhile.
  if (edDraft() !== before || before?.edits !== edits) {
    fmDraw();
    return;
  }
  // The file as it is now, in the place of the draft that showed. Its values are the page's.
  const draft = edNewDraft(found);
  if (before !== undefined) {
    yamlShifted(before.text, draft.text);
  }
  ed.drafts.set(workspace, draft);
  if (draft.check?.valid === true && wf.selection?.state === 'ok') {
    wf.selection = draft.check.projection;
  }
  edArrive(draft.check === null);
  if (draft.check === null) {
    void edCheck();
  }
  void edFollow();
}

// The number of a check that begins: only the answer of the newest one is the draft's check, whatever
// began it, so that of two checks of one text never both count.
function edNumber(): number {
  ed.checks += 1;
  return ed.checks;
}

// Checks the draft as it is now; the answer is the draft's check only for this draft, unedited, in
// this instance, and while no later check began (edNumber). It says which steps there are, so a step that is wanted opens then (wfArrive). The
// answer about the saved text gives the draft's base also when it comes later than that, and its was
// while the instance is the same; neither where a Save of a settings file ended since the check was sent
// (ed.saves), whose values it may not have.
async function edCheck(): Promise<void> {
  edStopTimer();
  const workspace = ed.workspace;
  const draft = edDraft();
  if (workspace === null || draft === undefined) {
    return;
  }
  const { instance, saves } = ed;
  const number = edNumber();
  const { edits, text: content } = draft;
  draft.check = null;
  draft.checkError = null;
  fmDraw();
  let answer: WorkflowOverlayPreview | undefined;
  let failure = '';
  try {
    answer = wfCheck(await edAnswer(post(`${overlayPath(workspace)}/validate`, { content })), workspace);
  } catch (error) {
    failure = error instanceof ActionError ? error.message : errorMessage(error);
  }
  const ofSaved = content === edClean(draft);
  const current = saves === ed.saves;
  if (answer !== undefined && ofSaved && instance === ed.instance) {
    if (draft.saved === null && ed.workspace === workspace) {
      answer = edStarted(answer);
    }
    if (current) {
      draft.was = answer;
    }
  }
  // Not over what the page read later, when the file may have had another text.
  const base = answer?.valid === true && ofSaved && current && !draft.reread ? answer.projection : null;
  if (base !== null) {
    draft.base = base;
  }
  if (number !== ed.checks || instance !== ed.instance || ed.workspace !== workspace || ed.drafts.get(workspace) !== draft || draft.edits !== edits) {
    // The draft where it shows is compared with those values now; its own check stays as it is.
    if (base !== null && edShownNow(workspace) && ed.drafts.get(workspace) === draft) {
      fmDraw();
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
  edFlush();
}

// The page drawn with what the draft's check answered: the step that is wanted opens (pending: once a
// later check is there), the YAML view's panel follows its cursor, and the focus that waits goes on.
function edArrive(pending = false): void {
  const opened = wfArrive(pending);
  const draft = edDraft();
  if (draft?.check?.valid === true) {
    draft.seen = draft.check.projection;
    draft.failed = null;
  } else if (draft?.check?.valid === false) {
    draft.failed = draft.check.diagnostic;
  }
  yamlSettled();
  fmDraw();
  if (opened !== null) {
    wfReveal(opened);
  }
  fmReturn();
}

// The draft's text changed: a check is due, and what was said of the text before holds no more. A
// conflict and a Save without an answer stay until Reload.
function edPut(draft: EdDraft, text: string): void {
  if (draft === edDraft()) {
    yamlShifted(draft.text, text);
  }
  draft.text = text;
  draft.edits += 1;
  draft.check = null;
  draft.checkError = null;
  draft.refused = false;
  if (!edLost(draft)) {
    draft.outcome = null;
  }
  if (ed.queued === draft) {
    ed.queued = null;
  }
  ed.undone = null;
  ed.gone = null;
  fm.saved = null;
  fm.note = null;
  edArm(false);
  edStopTimer();
}

// Whether the text takes no edit now: while its own Save is under way, or as edTextHeld says.
const edLocked = (draft: EdDraft): boolean => draft.saving || edTextHeld(draft) !== null;

// A text typed in the YAML view's field. A choice of the form under way is dropped: it was made over
// the text before; what waited for its end is read now (edFollow). Whether the text was taken.
function edTyped(text: string): boolean {
  const draft = edDraft();
  if (draft === undefined || edLocked(draft)) {
    return false;
  }
  if (fm.busy !== null) {
    fmStop();
  }
  edPut(draft, text);
  if (edStarterOld(draft)) {
    void edLoad(true);
  } else {
    ed.timer = setTimeout(() => {
      ed.timer = null;
      void edCheck();
    }, ED_CHECK_MS);
  }
  void edFollow();
  return true;
}

// Whether an entry goes by what a Save of that other one writes: one of the two is what all workspaces
// share. An entry that the page does not know yet (null) may.
const edGoesBy = (shown: string | null, saved: string): boolean => shown !== saved && (shown === null || shown === WP_ALL || saved === WP_ALL);

// The Save of another entry under way that the one shown goes by, in words; null: none.
function edOtherSave(): string | null {
  const saving = [...ed.drafts].find(([workspace, draft]) => draft.saving && edGoesBy(wf.workspace, workspace));
  return saving === undefined ? null : `Waiting for the Save of ${ED_TARGET.file(saving[0])}.`;
}

const ED_REREAD = 'Reading the settings files again after another Save.';
// What the entry shown waits for: such a Save, or the read after it, until what shows is no longer from
// before it (wf.stale). null: it does not wait.
const edHeld = (): string | null => edOtherSave() ?? (wf.stale !== null ? ED_REREAD : null);

const ED_READING = 'Reading the workflow file…';
// The words of a read of the file that failed.
const edUnread = (error: string | null): string => `The workflow file could not be read (${error}).`;
// What a workspace's text to start from waits for: while the shared settings file, by which it goes, may
// be another one it is read anew (edFollow, edLoad), and an edit would keep the one from before. null:
// nothing, or it is another text.
const edStarterWaits = (draft: EdDraft): string | null => (wpAll() || !edIsStarter(draft) ? null : edHeld() ?? (draft.outdated && (draft.unread === null || ed.loading) ? ED_REREAD : null));
// Why a text without unsaved changes takes no edit; null: it takes them, as one with changes does. After
// a read of its file that failed it takes none until one succeeded, however often it fails: the file may
// have another text by now.
function edTextHeld(draft: EdDraft | undefined): string | null {
  if (draft === undefined || edDirty(draft)) {
    return null;
  }
  return edStarterWaits(draft) ?? (draft.unread === null ? null : ed.loading ? ED_READING : edUnread(draft.unread));
}
// Whether that is a failed read and nothing is waited for: Retry reads again.
const edTextFailed = (draft: EdDraft | undefined): boolean => draft !== undefined && draft.unread !== null && !edDirty(draft) && !ed.loading && edStarterWaits(draft) === null;

// Save is on for unsaved changes, whatever their check says, but not during a choice of the form, a
// Save of the draft or of an entry it goes by, nor after a conflict or a Save without an answer (each
// waits for Reload).
const edCanSave = (draft: EdDraft): boolean => edDirty(draft) && !draft.saving && !edLost(draft) && fm.busy === null && edOtherSave() === null;
// Whether a Save waits: for the draft's check, or for the page to be read again.
const edWaits = (draft: EdDraft): boolean => draft.check === null || wf.stale !== null || wf.loading;

// Save: the text that was checked, over the digest read. While there is something to wait for it is
// done then (edFlush); a text with an error is not sent, and the cursor goes to the error. Once it is
// sent, the draft takes no edit until the answer (edLocked, fmWaits), which is applied to the draft
// whichever workspace is shown.
async function edSave(): Promise<void> {
  const workspace = ed.workspace;
  const draft = edDraft();
  if (workspace === null || draft === undefined || !edCanSave(draft)) {
    return;
  }
  if (edWaits(draft)) {
    ed.queued = draft;
    if (draft.checkError !== null) {
      void edCheck();
    } else {
      fmDraw();
    }
    return;
  }
  const { check: passed, text: content } = draft;
  if (passed?.valid !== true) {
    draft.refused = true;
    fmDraw();
    yamlToError();
    return;
  }
  draft.saving = true;
  draft.outcome = null;
  edArm(false);
  fmDraw();
  let arrived = false;
  try {
    const answer = await edAnswer(post(overlayPath(workspace), { content, sha256: draft.sha256 }));
    arrived = true;
    // One for another workspace, or that cannot be drawn, is thrown out before the draft takes anything of it.
    const saved = wfSaved(answer, workspace);
    draft.saved = content;
    draft.sha256 = saved.sha256;
    draft.base = saved.projection;
    draft.reread = false;
    draft.conflict = false;
    // The lines of the text are those its check gave.
    draft.was = { valid: true, projection: saved.projection, places: passed.places };
    draft.check = draft.was;
    draft.checkError = null;
    draft.seen = saved.projection;
    draft.outcome = null;
    // The file has this text now, whatever a read of it said before.
    draft.unread = null;
    fmSaved(workspace, saved.projection);
    edWrote(workspace);
    cwSaved(workspace, saved.projection);
  } catch (error) {
    if (error instanceof ActionError && error.code === 'overlay_changed') {
      draft.conflict = true;
      draft.outcome = { level: 'error', text: 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.' };
    } else if (error instanceof ActionError) {
      draft.outcome = { level: 'error', text: `Not saved: ${error.message}` };
    } else {
      draft.uncertain = true;
      edWrote(workspace);
      cwSaved(workspace, null);
      draft.outcome = { level: 'warn', text: `${edNoAnswer(arrived, error)}: the file may or may not be saved. Reload to read it before saving again.` };
    }
  }
  draft.saving = false;
  if (!edShownNow(workspace)) {
    wpUnsaved();
  }
  if (edShownNow(workspace) || edGoesBy(wf.workspace, workspace) || cwShows()) {
    // Of another entry too: what waited for this Save goes on, or says what it waits for now, and its
    // column of the comparison has the file's values.
    fmDraw();
  }
  void edFollow();
}

// The Save that waits done once there is nothing to wait for any more; dropped where its check had no
// answer, which the bar then says.
function edFlush(): void {
  const draft = ed.queued;
  if (draft === null || (draft.checkError === null && edWaits(draft) && draft === edDraft())) {
    return;
  }
  ed.queued = null;
  if (draft === edDraft() && draft.checkError === null && edCanSave(draft)) {
    void edSave();
  } else {
    fmDraw();
  }
}

// A Save wrote that entry's file, or may have: the entry shown is read again where it goes by it. What
// the check of another draft's saved text gave is from before (was), and after a Save of the shared
// settings a draft without a file began from a text of before. The same for what was undone last. An
// answer still to come from before it says nothing of a saved text either (ed.saves, edCheck).
function edWrote(workspace: string): void {
  ed.saves += 1;
  const undone = ed.undone === null ? [] : [[ed.undone.workspace, ed.undone] as const];
  for (const [name, draft] of [...ed.drafts, ...undone]) {
    if (edGoesBy(name, workspace)) {
      draft.was = null;
      draft.outdated ||= workspace === WP_ALL && draft.saved === null;
    }
  }
  if (edGoesBy(wf.workspace, workspace)) {
    wf.stale = 'due';
  }
}

// The entry shown read again where a Save of another one changed a file that it goes by (edWrote): the
// shared settings under a workspace, or a workspace's own values beside the shared ones. The draft that
// shows is checked again and stays as it is, but a starter in the YAML view is read anew.
// Until all answers are there the page stays as it is drawn, and then the focus, the scroll, the cursor
// and what is open stay too; a read of the file still under way starts again, at once where no text
// shows yet, else after them. A Save waits until they are drawn (edWaits), and a workspace's starter
// takes no edit (edStarterWaits).
// While a read of the page, a choice or a Save is under way it waits: each asks here again at its end,
// and so does what drops a choice (edTyped, edBringBack). Answers from before a later read, choice or
// Save are dropped, and where one did not come the page is read as after Retry, with the draft after
// it, each of which says so when it fails too; but where only the check of a text did not, of the one
// that shows or of a starter just read, and a later one had begun, that later one is the draft's
// (edNumber) and the page's answer is taken alone.
async function edFollow(): Promise<void> {
  if (wf.stale !== 'due' || ui.screen !== 'workflow' || wf.loading || fmWaits()) {
    return;
  }
  const { workspace, selection, load } = wf;
  if (workspace === null || selection === null) {
    // The page's read failed: Retry makes the next one.
    wf.stale = null;
    return;
  }
  wf.stale = 'reading';
  const draft = fmHeld();
  const edits = draft?.edits;
  if (draft === undefined || edIsStarter(draft)) {
    // An answer to an older read of the file may be from before that Save, also where the steps show by now.
    ed.instance += 1;
    ed.loading &&= edDraft() === undefined;
  }
  if (ed.loading && edDraft() === undefined) {
    void edLoad();
  }
  wf.follow += 1;
  const { follow } = wf;
  // Whether this is still the read that what is drawn waits for.
  const current = (): boolean => wf.stale === 'reading' && follow === wf.follow && ui.screen === 'workflow';
  const drafts = new Set(ed.drafts.values());
  const number = edNumber();
  // The draft to check: the one that shows, or the starter as it is now in its place.
  const checked = async (): Promise<{ to: EdDraft; check: WorkflowOverlayPreview } | null> => {
    const found = edIsStarter(draft) ? wfSource(await edAnswer(getText(overlayPath(workspace))), workspace) : null;
    const to = found === null ? draft : edNewDraft(found);
    if (to === undefined) {
      return null;
    }
    try {
      return { to, check: (found === null ? null : to.check) ?? wfCheck(await edAnswer(post(`${overlayPath(workspace)}/validate`, { content: to.text })), workspace) };
    } catch (error) {
      if (number !== ed.checks) {
        return null;
      }
      throw error;
    }
  };
  let answers: [WorkflowViewPayload, Awaited<ReturnType<typeof checked>>] | null = null;
  try {
    answers = await Promise.all([edAnswer(getText(wfPath(workspace))).then((text) => wfAnswer(text, workspace)), checked()]);
  } catch { // a request refused, cut, too late or without a usable answer for this workspace: all are made again below, where a failure is said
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
    // The text that shows stays in its field; its check comes after the page's read.
    await loadWorkflowView(cwShows() || (edOpen() && edDraft() !== undefined));
    return;
  }
  wf.stale = null;
  const [data, found] = answers;
  let again = false;
  if (found !== null && edDraft() === draft && (found.to === draft ? draft.edits === edits : edIsStarter(draft))) {
    // An older check or read of the file still under way says nothing any more; a text without unsaved
    // changes that was being read is read again below.
    again = ed.loading && found.to === draft && !edDirty(draft);
    // A check of this very text that began later is the one that counts (edNumber).
    if (found.to !== draft || number === ed.checks) {
      ed.instance += 1;
      ed.loading = false;
      found.to.check = found.check;
      found.to.checkError = null;
      if (!edDirty(found.to)) {
        found.to.was = found.check;
      }
      if (draft !== undefined) {
        yamlShifted(draft.text, found.to.text);
      }
      ed.drafts.set(workspace, found.to);
      drafts.add(found.to);
    }
  }
  wfTake(data, drafts);
  edArrive(edOpen() ? edDraft()?.check == null : fmDraft()?.check === null);
  edFlush();
  if (again) {
    void edLoad(true);
  }
}

// Reload: nothing while the draft's Save is under way; a draft with changes arms first; then the page
// and its file are read again. Whether the draft went.
function edReload(): boolean {
  const draft = edDraft();
  if (draft?.saving === true || ed.workspace === null) {
    return false;
  }
  if (draft !== undefined && edDirty(draft) && !ed.armed) {
    edArm(true);
    fmDraw();
    return false;
  }
  ed.drafts.delete(ed.workspace);
  edLeave(ed.workspace);
  // The comparison stays while its one column is read.
  void loadWorkflowView(cwShows());
  if (cwShows()) {
    fmDraw();
  }
  return true;
}

// "Undo all": the saved text again, or the one to start from, with the check it had; nothing is read,
// but a text to start from that is older than the shared settings file.
function edUndo(): void {
  const draft = fmDraft();
  if (draft === undefined || ed.workspace === null || draft.saving || edLost(draft) || fm.busy !== null) {
    return;
  }
  const { text, saved, sha256, starter, was, base, reread, outdated } = draft;
  edPut(draft, edClean(draft));
  draft.check = was;
  if (base !== null) {
    // The page's own read may be older than the file the draft began from.
    wf.selection = base;
  }
  ed.undone = { workspace: ed.workspace, text, saved, sha256, starter, was, base, reread, outdated };
  edArrive();
  if (edOpen() && edStarterOld(draft)) {
    void edLoad(true);
  } else if (edOpen() && was === null) {
    void edCheck();
  }
}

// "Bring them back": the text undone, over the version of the file it was based on. A choice of the form
// under way is dropped: it was made over the saved text; what waited for its end is read now (edFollow).
function edBringBack(): void {
  const { undone } = ed;
  if (undone === null || undone.workspace !== ed.workspace) {
    return;
  }
  fmStop();
  const { workspace, text, ...known } = undone;
  const draft = edDraft() ?? { ...edNewDraft({ content: known.saved, sha256: known.sha256, starter: known.starter, check: known.was }), unread: ed.loadError };
  Object.assign(draft, known);
  edPut(draft, text);
  // A read of the file under way is over with it: this draft is in its place.
  edRenew();
  ed.drafts.set(workspace, draft);
  void edCheck();
  void edFollow();
}

// The words of a check that refused the text, after the file and the line where the line is in it.
function edErrorText({ message, line }: WorkflowOverlayDiagnostic): string {
  return line === undefined ? message : `${ED_TARGET.file(ed.workspace ?? '')}, line ${line}: ${message}`;
}

// The status line of unsaved changes: the Save under way or waiting, else the Save of another entry,
// else why only Reload leads on, else what is wrong with the text by its check, which is later than a
// refused Save (only a text that passed is sent, and the page opened again checks it again), else that
// refusal, else the check's state.
function edStatus(draft: EdDraft): { level: string; text: string } {
  if (draft.saving) {
    return { level: 'muted', text: 'Saving…' };
  }
  if (ed.queued === draft) {
    return { level: 'muted', text: 'Checking, then saving…' };
  }
  const other = edLost(draft) ? null : edOtherSave();
  if (other !== null) {
    return { level: 'muted', text: other };
  }
  const outcome = draft.outcome === null ? null : { level: draft.outcome.level === 'warn' ? 'we-warn' : 'err-text', text: draft.outcome.text };
  if (outcome !== null && edLost(draft)) {
    return outcome;
  }
  if (draft.checkError !== null) {
    return { level: 'err-text', text: `The draft could not be checked (${draft.checkError}).` };
  }
  if (draft.check?.valid === false) {
    return { level: 'err-text', text: `${draft.refused ? 'Not saved. ' : ''}${edErrorText(draft.check.diagnostic)}` };
  }
  return outcome ?? { level: 'muted', text: draft.check === null ? 'Checking the draft…' : 'The draft passes its checks; it is not saved yet.' };
}
