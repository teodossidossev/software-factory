// workflow-editor.js, in-memory drafts of workspace and shared workflow YAML.
// Save sends checked text with the digest of the file it was based on.
// Changes are picked up by other pages on their next read.
// The editor of an own workflow (workflow-file-editor.ts) shares the words of a Save that did not go
// through and the two clicks of Reload.
'use strict';

// Debounce validation while the user is typing.
const ED_CHECK_MS = 300;
const ED_WAIT_MS = 60_000;
const ED_TARGET = { get source(): 'overlay' | 'shared' { return wpAll() ? 'shared' : 'overlay'; }, file: (workspace: string): string => `workflows/${workspace}.yaml` };

type EdCheck = WorkflowOverlayPreview;

interface EdDraft {
  // Null means there is no file.
  saved: string | null;
  sha256: string | null;
  starter: string;
  text: string;
  edits: number;
  // Null while due, running or unavailable.
  check: EdCheck | null;
  checkError: string | null;
  saving: boolean;
  outcome: { level: 'ok' | 'error' | 'warn'; text: string } | null;
  conflict: boolean;
  // Write unconfirmed. Reload first.
  uncertain: boolean;
  refused: boolean;
  // Last passing projection for the YAML view.
  seen: WfShown | null;
  // Last diagnostic until a check passes.
  failed: WorkflowOverlayDiagnostic | null;
  // Check for the saved text or starter.
  was: EdCheck | null;
  // Projection to compare edits against.
  base: WfShown | null;
  // The base came from a page read.
  reread: boolean;
  // Shared settings may have changed the starter.
  outdated: boolean;
  // Failed read blocks edits to clean text.
  unread: string | null;
}

// Keep the original digest so restoring edits also restores the conflict check.
type EdUndone = { workspace: string } & Pick<EdDraft, 'text' | 'saved' | 'sha256' | 'starter' | 'was' | 'base' | 'reread' | 'outdated'>;
// The removed step can be restored across saves and rereads. Null refused means no error.
type EdGone = { workspace: string; id: string; name: string; before: string; after: string; refused: string | null };

// The first click on Reload arms it for a moment.
interface EdArm { armed: boolean; armTimer: ReturnType<typeof setTimeout> | null }

const ed: EdArm & {
  workspace: string | null;
  // Guards replies after a read or navigation.
  instance: number;
  loading: boolean;
  loadError: string | null;
  drafts: Map<string, EdDraft>;
  timer: ReturnType<typeof setTimeout> | null;
  checks: number;
  // Counts definite and possible writes.
  saves: number;
  queued: EdDraft | null;
  undone: EdUndone | null;
  gone: EdGone | null;
} = { workspace: null, instance: 0, loading: false, loadError: null, drafts: new Map(), timer: null, checks: 0, saves: 0, armed: false, armTimer: null, queued: null, undone: null, gone: null };

const overlayPath = (workspace: string): string => `api/workspaces/${encodeURIComponent(workspace)}/workflow-overlay`;
const edDraft = (): EdDraft | undefined => (ed.workspace === null ? undefined : ed.drafts.get(ed.workspace));
const edClean = (draft: Pick<EdDraft, 'saved' | 'starter'>): string => draft.saved ?? draft.starter;
const edEdited = (draft: EdDraft): boolean => draft.text !== edClean(draft);
const edLost = (draft: Pick<EdDraft, 'conflict' | 'uncertain'>): boolean => draft.conflict || draft.uncertain;
// Treat a conflict or uncertain Save as dirty even if the text matches the saved copy.
const edDirty = (draft: EdDraft): boolean => edEdited(draft) || edLost(draft);
const edShownNow =(workspace: string): boolean => ed.workspace === workspace && ui.screen === 'workflow';
const edOpen = (): boolean => ui.screen === 'workflow' && wf.view === 'yaml' && wf.canEdit;
const workflowUnsaved = (): boolean => [...ed.drafts.values()].some(edDirty) || wfeUnsaved();

// A valid starter projects a file that does not exist. Clear its presence flag.
const edStarted = <T extends EdCheck | null>(check: T): T => (check?.valid !== true ? check : { ...check, projection: { ...check.projection, [wpAll() ? 'shared' : 'overlay']: false } });

function edNewDraft(found: WorkflowOverlaySource): EdDraft {
  const check = found.content === null ? edStarted(found.check) : found.check;
  const projection = check?.valid === true ? check.projection : null;
  const starter = found.starter ?? '';
  return {
    saved: found.content, sha256: found.sha256, starter, text: found.content ?? starter, edits: 0, check, checkError: null, saving: false, outcome: null, conflict: false, uncertain: false, refused: false,
    seen: projection, failed: check?.valid === false ? check.diagnostic : null, was: check, base: projection, reread: false, outdated: false, unread: null,
  };
}

// Time out the wait without cancelling the request.
function edAnswer<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ED_WAIT_MS / 1000} s`)), ED_WAIT_MS);
  });
  return Promise.race([request, late]).finally(() => clearTimeout(timer));
}

const edNoAnswer = (arrived: boolean, error: unknown): string => `The answer ${arrived ? 'cannot be used' : 'did not arrive'} (${errorMessage(error)})`;
// Both hold every further Save until Reload.
const ED_CONFLICT = 'The file changed since it was read; your draft is kept. Reload reads the file again and discards the draft.';
const edUnconfirmed = (arrived: boolean, error: unknown): string => `${edNoAnswer(arrived, error)}: the file may or may not be saved. Reload to read it before saving again.`;

function edStopTimer(): void {
  clearTimeout(ed.timer ?? undefined);
  ed.timer = null;
}

const edArm = (on: boolean): void => edArmIn(ed, on, fmDraw);
function edArmIn(place: EdArm, on: boolean, draw: () => void): void {
  clearTimeout(place.armTimer ?? undefined);
  place.armed = on;
  place.armTimer = !on ? null : setTimeout(() => {
    place.armTimer = null;
    place.armed = false;
    draw();
  }, ARM_MS);
}

// A dirty draft needs a second Reload click: the first arms the button. True means that the caller may
// read the file again.
function edDiscards(place: EdArm, dirty: boolean, draw: () => void): boolean {
  if (!dirty || place.armed) {
    return true;
  }
  edArmIn(place, true, draw);
  draw();
  return false;
}

// Discard pending file reads and checks of edits. A saved-text check may still refresh the base.
function edRenew(): void {
  ed.instance += 1;
  ed.loading = false;
  ed.loadError = null;
  edStopTimer();
  edArm(false);
}

// Keep drafts across navigation. Cancel queued saves and clear undo state.
function edLeave(workspace: string | null): void {
  ed.workspace = workspace;
  ed.queued = null;
  ed.undone = null;
  ed.gone = null;
  wsClose();
  edRenew();
  fmDrop();
}

// Pass the drafts that existed when the read began so it cannot replace a newer draft's base.
// Compare against the fresh saved values so outside changes are not marked as draft edits.
function edPageRead(selection: WorkflowViewSelection | null, drafts: ReadonlySet<EdDraft>): void {
  if (selection?.state !== 'ok') {
    return;
  }
  const draft = ed.drafts.get(selection.workspace);
  if (draft !== undefined && !drafts.has(draft)) {
    return;
  }
  // Refresh the undo base even when a file read has removed the draft.
  const undone = ed.undone?.workspace === selection.workspace ? ed.undone : null;
  for (const known of [draft, undone]) {
    if (known != null) {
      known.base = selection;
      known.reread = true;
    }
  }
}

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

// Shared settings can change the unedited starter for a workspace with no file.
const edIsStarter = (draft: EdDraft | undefined): draft is EdDraft => draft !== undefined && draft.saved === null && !edDirty(draft);
const edStarterOld = (draft: EdDraft | undefined): boolean => edIsStarter(draft) && draft.outdated;

// With keep, preserve the displayed text and cursor while reading and on failure.
// A failed read locks clean text until Retry succeeds. Edits made during the read survive.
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
    // Preserve scroll when a file reread also redraws the Steps view.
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
        // Restart the check cancelled by this read if the user has made no edits.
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
  // An edit or a replacement draft wins over the file read.
  if (edDraft() !== before || before?.edits !== edits) {
    fmDraw();
    return;
  }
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

// Only the latest started validation can update the current text's check.
function edNumber(): number {
  ed.checks += 1;
  return ed.checks;
}

// Discard draft checks after edits, navigation or a newer check.
// A saved-text check can still set the base and, in the same editor instance, be reused by Undo.
// Any definite or possible write during validation invalidates both saved-text updates.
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
  // A page read may know a newer saved file, so keep its base.
  const base = answer?.valid === true && ofSaved && current && !draft.reread ? answer.projection : null;
  if (base !== null) {
    draft.base = base;
  }
  if (number !== ed.checks || instance !== ed.instance || ed.workspace !== workspace || ed.drafts.get(workspace) !== draft || draft.edits !== edits) {
    // Draw changes against the new base without replacing the draft's check.
    if (base !== null && edShownNow(workspace) && ed.drafts.get(workspace) === draft) {
      fmDraw();
    }
    return;
  }
  if (answer !== undefined) {
    draft.check = answer;
  } else if (draft.check === null) {
    // Keep the check if a Save supplied one during validation.
    draft.checkError = failure;
  }
  edArrive();
  edFlush();
}

// With pending set, keep the requested step for the next check to resolve.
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

// Editing cancels a queued Save. A conflict or uncertain Save requires Reload.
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

const edLocked = (draft: EdDraft): boolean => draft.saving || edTextHeld(draft) !== null;

// Drop the form choice because it was submitted against the previous text.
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

// Shared settings and workspace files can affect each other. Treat an unknown view as dependent.
const edGoesBy = (shown: string | null, saved: string): boolean => shown !== saved && (shown === null || shown === WP_ALL || saved === WP_ALL);

function edOtherSave(): string | null {
  const saving = [...ed.drafts].find(([workspace, draft]) => draft.saving && edGoesBy(wf.workspace, workspace));
  return saving === undefined ? null : `Waiting for the Save of ${ED_TARGET.file(saving[0])}.`;
}

const ED_REREAD = 'Reading the settings files again after another Save.';
const edHeld = (): string | null => edOtherSave() ?? (wf.stale !== null ? ED_REREAD : null);

const ED_READING = 'Reading the workflow file…';
const edUnread = (error: string | null): string => `The workflow file could not be read (${error}).`;
// Lock clean starters while shared settings refresh so typing cannot preserve stale starter text.
const edStarterWaits = (draft: EdDraft): string | null => (wpAll() || !edIsStarter(draft) ? null : edHeld() ?? (draft.outdated && (draft.unread === null || ed.loading) ? ED_REREAD : null));
// A clean draft whose file read failed stays locked until a read succeeds.
function edTextHeld(draft: EdDraft | undefined): string | null {
  if (draft === undefined || edDirty(draft)) {
    return null;
  }
  return edStarterWaits(draft) ?? (draft.unread === null ? null : ed.loading ? ED_READING : edUnread(draft.unread));
}
const edTextFailed = (draft: EdDraft | undefined): boolean => draft !== undefined && draft.unread !== null && !edDirty(draft) && !ed.loading && edStarterWaits(draft) === null;

const edCanSave = (draft: EdDraft): boolean => edDirty(draft) && !draft.saving && !edLost(draft) && fm.busy === null && edOtherSave() === null;
const edWaits = (draft: EdDraft): boolean => draft.check === null || wf.stale !== null || wf.loading;

// A queued Save waits for validation and fresh settings. Send only validated text with its digest.
// Lock the draft until the answer, even if the user changes workspaces.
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
    // Verify the answer before adopting a digest or projection.
    const saved = wfSaved(answer, workspace);
    draft.saved = content;
    draft.sha256 = saved.sha256;
    draft.base = saved.projection;
    draft.reread = false;
    draft.conflict = false;
    // Save supplies the projection. Keep the validation's line locations for this text.
    draft.was = { valid: true, projection: saved.projection, places: passed.places };
    draft.check = draft.was;
    draft.checkError = null;
    draft.seen = saved.projection;
    draft.outcome = null;
    draft.unread = null;
    fmSaved(workspace, saved.projection);
    edWrote(workspace);
    cwSaved(workspace, saved.projection);
  } catch (error) {
    if (error instanceof ActionError && error.code === 'overlay_changed') {
      draft.conflict = true;
      draft.outcome = { level: 'error', text: ED_CONFLICT };
    } else if (error instanceof ActionError) {
      draft.outcome = { level: 'error', text: `Not saved: ${error.message}` };
    } else {
      draft.uncertain = true;
      edWrote(workspace);
      cwSaved(workspace, null);
      draft.outcome = { level: 'warn', text: edUnconfirmed(arrived, error) };
    }
  }
  draft.saving = false;
  if (!edShownNow(workspace)) {
    wpUnsaved();
  }
  if (edShownNow(workspace) || edGoesBy(wf.workspace, workspace) || cwShows()) {
    fmDraw();
  }
  void edFollow();
}

// Drop a queued Save if validation could not answer or the user left its draft.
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

// A definite or possible write invalidates dependent undo checks and may change unedited starters.
// Count it so older validations cannot become the saved baseline.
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

// The same for a definite or possible write of an own workflow, which the workspace's settings may
// extend: their saved text needs a new check before Undo shows it. The page reads itself again on entry.
function edOwnWrote(workspace: string): void {
  ed.saves += 1;
  for (const [name, draft] of ed.drafts) {
    if (name === workspace || edGoesBy(name, workspace)) {
      draft.was = null;
    }
  }
}

// Refresh after a file this view depends on may have changed. Keep the draft and view in place.
// Wait for active reads, form choices and saves. Recheck the draft or reread a clean YAML starter.
// Use the normal page read on failure. If only a superseded check failed, take the page answer.
async function edFollow(): Promise<void> {
  if (wf.stale !== 'due' || ui.screen !== 'workflow' || wf.loading || fmWaits()) {
    return;
  }
  const { workspace, selection, load } = wf;
  if (workspace === null || selection === null) {
    wf.stale = null;
    return;
  }
  wf.stale = 'reading';
  const draft = fmHeld();
  const edits = draft?.edits;
  if (draft === undefined || edIsStarter(draft)) {
    // A file read already in flight may predate the Save, even after switching views.
    ed.instance += 1;
    ed.loading &&= edDraft() === undefined;
  }
  if (ed.loading && edDraft() === undefined) {
    void edLoad();
  }
  wf.follow += 1;
  const { follow } = wf;
  const current = (): boolean => wf.stale === 'reading' && follow === wf.follow && ui.screen === 'workflow';
  const drafts = new Set(ed.drafts.values());
  const number = edNumber();
  // Reread a clean starter because the shared file can change its text.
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
    // Wait for both replies so the draft check and saved settings are drawn together.
    answers = await Promise.all([edAnswer(getText(wfPath(workspace))).then((text) => wfAnswer(text, workspace)), checked()]);
  } catch { // Failed or unusable replies fall back to a normal page read that can report errors.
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
    await loadWorkflowView(cwShows() || (edOpen() && edDraft() !== undefined));
    return;
  }
  wf.stale = null;
  const [data, found] = answers;
  let again = false;
  if (found !== null && edDraft() === draft && (found.to === draft ? draft.edits === edits : edIsStarter(draft))) {
    // Restart an interrupted file read for clean text.
    again = ed.loading && found.to === draft && !edDirty(draft);
    // A newer check of the same draft wins. A reread starter has its own check.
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

// True means the reload started.
function edReload(): boolean {
  const draft = edDraft();
  if (draft?.saving === true || ed.workspace === null || !edDiscards(ed, draft !== undefined && edDirty(draft), fmDraw)) {
    return false;
  }
  ed.drafts.delete(ed.workspace);
  edLeave(ed.workspace);
  // Keep the comparison visible while its active column reloads.
  void loadWorkflowView(cwShows());
  if (cwShows()) {
    fmDraw();
  }
  return true;
}

// Reuse the saved check. In YAML, reread an outdated starter or check again if nothing is cached.
function edUndo(): void {
  const draft = fmDraft();
  if (draft === undefined || ed.workspace === null || draft.saving || edLost(draft) || fm.busy !== null) {
    return;
  }
  const { text, saved, sha256, starter, was, base, reread, outdated } = draft;
  edPut(draft, edClean(draft));
  draft.check = was;
  if (base !== null) {
    // The draft's base may know a newer saved file than the page does.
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

// Restore edits against their original digest. Drop form choices made against the clean text.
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
  // Invalidate any file read that could replace the restored draft.
  edRenew();
  ed.drafts.set(workspace, draft);
  void edCheck();
  void edFollow();
}

function edErrorText({ message, line }: WorkflowOverlayDiagnostic): string {
  return line === undefined ? message : `${ED_TARGET.file(ed.workspace ?? '')}, line ${line}: ${message}`;
}

// Show this draft's Reload message before a wait for another file's Save or a validation error.
// A current validation error takes precedence over an ordinary Save refusal.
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
