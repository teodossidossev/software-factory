// workflow-form.js, the dashboard's script right after workflow-editor.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-form.ts into dist/web/: the Workflow page's form, which
// chooses a value of the workspace shown in its own file, or of all workspaces in the one they share
// (wpAll), here "the workspace's file" too: a model or an effort, whether a step, the
// plan check or the plan revision runs, who checks a plan, in how many rounds it is revised, and what
// becomes of what a step of the workspace's own finds. A step added or removed goes the same way
// (workflow-step.js). The values it knows are the projection's choices, each by its place in that file
// ("steps.implement.effort"). In the details a value's row has its controls under it: the allowed
// values, the effort levels or the model names in use as buttons, a field for another name, and the
// button that gives the workspace's own value back; only where the page's answer says
// can_edit_overlay and has form and choices. They are the same in
// every view of the page: beside the steps, beside the table of the comparison, and beside the text for
// the step at its cursor. Where
// wpMeaning has a sentence on a value, it stands under it, for whoever cannot edit too.
//
// A choice changes the workspace's draft, whose text the YAML view shows (workflow-editor.js), and
// writes nothing: in the steps without unsaved changes the file is read first, with its check, then the
// check gets the text with the one value to change and answers the new text and its projection. A choice
// that is not taken leaves the draft as it was and says why beside its control. An answer that comes
// after the page was left, another workspace was chosen or something was typed is dropped; one that does
// not come within ED_WAIT_MS counts as not arrived. A draft whose text is the saved one again goes,
// unless only Reload leads on from it (edLost), and the page is read again. While a draft has unsaved changes a bar under every view names each value
// that differs from the saved file, or the error of the text with the way to its line, with Save and
// "Undo all"; after that it has "Bring them back". Every string of the answers is set as text. A classic script, loaded in order with
// defer, sharing the page's globals with the others. This file has no import or export on purpose:
// the compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

const FM_RUNS = 'Jobs, plan checks and plan revisions that start after Save take these values; running ones keep theirs. A plan revision that these values no longer allow stops.';
// A name the server left out of its answer (src/dashboard-workflow.ts NOT_SHOWN): none to choose.
const FM_NOT_SHOWN = '<may be a path: not shown>';

// The form: the number of the last choice (an answer to an older one is dropped), the choice under
// way (its place and the control used), why the last one was not taken (name: the value's, for where
// it stands apart from its row), the names typed and not taken yet, by workspace and place, the
// workspace whose Save the bar still says, whether the focus waits for the page's read, and the value
// of the rail that led into the details (its step's key and its place).
const fm: {
  run: number;
  busy: { at: string; used: string } | null;
  note: { at: string; name: string; text: string } | null;
  typed: Map<string, string>;
  saved: string | null;
  returning: boolean;
  from: { key: string; at: string } | null;
} = { run: 0, busy: null, note: null, typed: new Map(), saved: null, returning: false, from: null };

// The choice under way, why the last one was not taken and a focus that waits are dropped; the bar goes
// on saying that a Save was done.
function fmStop(): void {
  fm.run += 1;
  fm.busy = null;
  fm.note = null;
  fm.returning = false;
}
// The same, and the bar's word of the Save.
function fmDrop(): void {
  fmStop();
  fm.saved = null;
}

// The unsaved draft of the workspace shown, also while a column of the comparison is drawn as that one
// (wpWithWorkspace) and the editor holds another.
function fmDraft(): EdDraft | undefined {
  const draft = wf.workspace === null ? undefined : ed.drafts.get(wf.workspace);
  return draft !== undefined && edDirty(draft) ? draft : undefined;
}

// A value by its place, in a projection: the step or stage that has it (its key and its name),
// whether the file the form changes states it (a null of its own included, which the projection shows
// as the setting's value), the mark of a name that is not shown, and the value with its words.
interface FmPlace { key: string; name: string; own: boolean; mark: string | undefined; value: WpValue }

function fmPlace(shown: WfShown, at: string): FmPlace | undefined {
  const choice = shown.choices !== undefined && Object.hasOwn(shown.choices, at) ? shown.choices[at] : undefined;
  const found = (key: string, name: string, value: WpValue): FmPlace => ({ key, name, own: choice?.own ?? value.item.from === ED_TARGET.source, mark: choice?.mark, value });
  const step = /^steps\.([^.]+)\.(model|effort|enabled|findings)$/.exec(at);
  if (step !== null) {
    const node = wpSteps(shown).find((item) => item.id === step[1]);
    const value = node === undefined ? null : step[2] === 'enabled' ? wpStepSwitch(node) : step[2] === 'findings' ? wpStepFindings(node) : wpStepValue(shown, node, step[2] as WpField);
    return node === undefined || value === null ? undefined : found(node.id, wpStepWords(node).name, value);
  }
  for (const stage of shown.planning?.stages ?? []) {
    const value = [...wpStageChosen(stage), ...wpStageValues(stage)].find(([place]) => place === at)?.[1];
    if (value !== undefined) {
      return found(`plan:${stage.id}`, stage.label, value);
    }
  }
  return undefined;
}

// The saved file's projection as the draft knows it (EdDraft's base), else the page's last read.
const fmSavedView = (draft: EdDraft): WfShown | null => draft.base ?? (wf.selection?.state === 'ok' ? wf.selection : null);

const fmSame = (one: FmPlace, other: FmPlace): boolean => one.own === other.own && one.mark === other.mark && one.value.item.value === other.value.item.value && one.value.item.from === other.value.item.from && one.value.item.setting === other.value.item.setting;

// A value on the rail: whether the workspace's own file sets it, and the words after it for that and
// for one different from the saved file while the draft is what the page draws.
function fmMark(shown: WfShown, at: string): { own: boolean; mark: string } {
  const place = fmPlace(shown, at);
  const draft = fmDraft();
  const saved = draft?.check?.valid === true && draft.check.projection === shown ? fmSavedView(draft) : null;
  const before = saved === null ? undefined : fmPlace(saved, at);
  const unsaved = saved !== null && place !== undefined && (before === undefined || !fmSame(place, before));
  // What the settings of all workspaces set is in no workspace alone.
  const own = place?.own === true && !wpAll();
  return { own, mark: [...(own ? ['only here'] : []), ...(unsaved ? ['not saved'] : [])].join(', ') };
}

// The draft a choice changes: the text that the YAML view shows, else one with unsaved changes.
const fmHeld = (): EdDraft | undefined => (edOpen() ? edDraft() : fmDraft());

// Whether the rows have controls: the file's routes answer here, the answer has form and choices, and
// what shows is no older than the draft; beside the text also while it is checked, when they are off
// (fmOff).
function fmEditable(shown: WfShown): boolean {
  const draft = fmHeld();
  return wf.canEdit && wf.form !== null && shown.choices !== undefined
    && (draft === undefined ? !edOpen() : draft.check?.valid === true || (edOpen() && draft.check === null && draft.seen === shown));
}
const fmChoosable = (shown: WfShown, at: string): boolean => fmEditable(shown) && Object.hasOwn(shown.choices!, at);
// Whether a choice or the Save of the draft shown is under way, or what fmFirstShared says.
const fmWaits = (): boolean => fm.busy !== null || (ed.workspace === wf.workspace && edDraft()?.saving === true) || fmFirstShared();
// Whether the controls are off for now: that, or the comparison stays as drawn while the page is read, or
// beside the text its check is under way or it takes no edit (edTextHeld).
const fmOff = (): boolean => fmWaits() || (cwShows() && wf.loading) || (edOpen() && (edDraft()?.check === null || edTextHeld(edDraft()) !== null));
// Whether the first shared settings file is being saved while a workspace without a file and without
// unsaved changes shows: that Save decides which text its first change begins from. After it a choice
// reads that text by itself (fmChange).
function fmFirstShared(): boolean {
  const shared = ed.drafts.get(WP_ALL);
  return shared?.saving === true && shared.saved === null && !wpAll() && fmDraft() === undefined && wf.selection?.state === 'ok' && !wf.selection.overlay;
}

const fmIsField = (node: Element | null): node is HTMLInputElement => node?.tagName === 'INPUT';

// A control turned off for now; the one that was used keeps the focus, and does nothing.
function fmSwitch(node: HTMLButtonElement | HTMLInputElement): void {
  if (fm.busy !== null && node.dataset.wf === fm.busy.used) {
    node.setAttribute('aria-disabled', 'true');
    if (fmIsField(node)) {
      node.readOnly = true;
    }
  } else if (fmOff()) {
    node.disabled = true;
  }
}

// The model names an agent's rows offer: those of the page's answer, of the workflow shown and, for
// Codex, its own model; each once, sorted.
function fmNames(shown: WfShown, agent: 'claude' | 'codex'): string[] {
  const names = Object.entries(shown.choices ?? {}).filter(([at, choice]) => choice.agent === agent && at.endsWith('.model'))
    .flatMap(([at, choice]) => [fmPlace(shown, at)?.value.item.value, choice.below.value]);
  return [...new Set([...wf.form!.models[agent], ...names, agent === 'codex' ? wf.codex.model.value : null])]
    .filter((name): name is string => typeof name === 'string' && name !== FM_NOT_SHOWN).sort();
}

const fmTypedKey = (at: string): string => `${wf.workspace ?? ''} ${at}`;

// The field for a name that is not among the buttons, with its button and its sentence.
function fmTyped(shown: WfShown, at: string): HTMLElement[] {
  const label = el('label', 'fm-other');
  const field = el('input');
  field.type = 'text';
  field.value = fm.typed.get(fmTypedKey(at)) ?? '';
  field.dataset.wf = `fm:${at}:name`;
  field.setAttribute('autocomplete', 'off');
  field.setAttribute('spellcheck', 'false');
  label.append(el('span', '', 'Another name'), field);
  const use = button('btn small', 'Use this name', { wf: `fm:${at}:use` });
  use.disabled = field.value.trim() === '';
  const take = (used: HTMLElement): void => {
    const name = field.value.trim();
    if (name !== '') {
      void fmChoose(at, name, used.dataset.wf!, true);
    }
  };
  field.addEventListener('input', () => {
    fm.typed.set(fmTypedKey(at), field.value);
    use.disabled = field.value.trim() === '';
  });
  field.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      take(field);
    }
  });
  use.addEventListener('click', () => take(use));
  fmSwitch(field);
  fmSwitch(use);
  const what = at.startsWith('planning.task_check.') || wpOfPlan(shown, at) ? 'a plan check' : at.startsWith('planning.plan_revision.') ? 'a plan revision' : 'a job';
  const row = el('div', 'fm-typed');
  row.append(label, use);
  return [row, el('p', 'muted fs12', `Nothing checks this name before ${what} starts with it.`)];
}

// The controls under a value's row: the allowed values, the levels or the names, the one in force
// pressed, another name for a model, the button that gives the own value back, and what they wait for
// or what became of the last choice.
function fmControls(shown: WfShown, at: string): HTMLElement[] {
  const place = fmPlace(shown, at);
  if (place === undefined || !fmChoosable(shown, at)) {
    return [];
  }
  const { field, label, codex, item } = place.value;
  const { agent, values, below } = shown.choices![at]!;
  const box = el('div', 'fm');
  const group = el('div', field === 'model' ? 'fm-names' : 'seg2');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  for (const value of values ?? (agent === undefined ? [] : field === 'effort' ? wf.form!.efforts[agent] : fmNames(shown, agent))) {
    const words = wpPickWords(field, value);
    const pick = button(`fm-pick${item.value === value ? ' on' : ''}`, words, { wf: `fm:${at}=${value}` });
    pick.setAttribute('aria-pressed', String(item.value === value));
    if (field === 'model' && words !== value) {
      pick.append(document.createTextNode(' '), el('code', '', String(value)));
    }
    pick.addEventListener('click', () => void fmChoose(at, value, pick.dataset.wf!));
    fmSwitch(pick);
    group.append(pick);
  }
  box.append(group, ...(field === 'model' ? fmTyped(shown, at) : []));
  if (place.own) {
    const whose = below.from === 'workspaces.json' ? 'value from workspaces.json' : below.from === 'shared' ? 'shared value' : below.from === 'task_check' ? 'plan check\'s value' : 'factory\'s value';
    const words = wpEachOwn(below.value, below.from) ? `Use ${WP_EACH_OWN} value` : `Use the ${whose}: ${wpValueWords(codex, field, below.value)}`;
    const back = button('btn small fm-back', words, { wf: `fm:${at}:back` });
    back.addEventListener('click', () => void fmChoose(at, null, back.dataset.wf!));
    fmSwitch(back);
    box.append(back);
  }
  const chosen = fm.busy?.at === at;
  const waits = chosen ? 'Checking your choice…' : fmFirstShared() ? edHeld() : edOpen() ? edTextHeld(edDraft()) : null;
  const note = el('p', `fm-note${waits !== null && (chosen || !(edOpen() && edTextFailed(edDraft()))) ? ' muted' : ' err-text'}`, waits ?? (fm.note?.at === at ? fm.note.text : ''));
  note.setAttribute('role', 'status');
  box.append(note);
  return [box];
}

// The rows of what is selected: a value the workspace's file can set in an element of its own, what
// it means (wpMeaning), its controls and, for all workspaces, who gets it (wpReach) under it, and a name
// for the rail's click (fmGo); and three sentences where the page's form does not reach: a step's or a
// planning stage's skills (in the steps; the YAML view has them beside), a model its launch does not
// take, and an added step without a switch. All go by the row's place, never by its name; data-at has it
// for the mark of the cursor's line (yamlPanel).
function fmRows(shown: WfShown, found: WfFound, rows: readonly WfSettingRow[]): HTMLElement {
  const step = found.kind === 'step' ? found.step : null;
  const list = el('dl', 'wf-dl');
  for (const [name, text, at] of rows) {
    const ofStep = (field: string): boolean => step !== null && at === `steps.${step.id}.${field}`;
    const row = el('dd');
    const means = at === undefined ? null : wpMeaning(shown, found, at);
    const meaning = means === null ? [] : [el('p', 'muted fs12', means)];
    const label = el('dt', '', name);
    if (at !== undefined) {
      label.dataset.at = at;
      row.dataset.at = at;
    }
    if (at !== undefined && shown.choices !== undefined && Object.hasOwn(shown.choices, at)) {
      row.dataset.wf = `row:${at}`;
      row.setAttribute('tabindex', '-1');
      const reach = wpReach(shown, at);
      row.append(el('span', 'wf-value', text), ...meaning, ...fmControls(shown, at), ...(reach === null ? [] : [el('p', 'muted fs12', reach)]));
    } else {
      row.textContent = text;
      row.append(...meaning);
      if (ofStep('model') && fmChoosable(shown, `steps.${step!.id}.effort`)) {
        row.append(el('p', 'muted fs12', 'This step always takes the factory\'s model.'));
      }
      const without = ofStep('enabled') && fmEditable(shown) ? wpNoSwitch(shown, step!) : null;
      if (without !== null) {
        row.append(el('p', 'muted fs12', without));
      }
    }
    const skills = step === null ? at?.endsWith('.skills') === true : ofStep('skills') && step.executor_kind === 'agent';
    if (skills && wf.canEdit && !edOpen()) {
      row.append(el('p', 'muted fs12', 'Skills are chosen in the YAML, step by step.'));
    }
    list.append(label, row);
  }
  return list;
}

// Why the settings of a step have no controls in the steps while the text has an error, above them;
// nothing where none of them could be changed anyway.
function fmLocked(shown: WfShown, rows: readonly WfSettingRow[]): HTMLElement[] {
  const check = edOpen() ? undefined : fmDraft()?.check;
  if (check?.valid !== false || !rows.some(([, , at]) => at !== undefined && shown.choices !== undefined && Object.hasOwn(shown.choices, at))) {
    return [];
  }
  const { line } = check.diagnostic;
  return [el('p', 'err-text fm-note', `These values cannot be changed now: ${ED_TARGET.file(wf.workspace ?? '')} ${line === undefined ? 'does not pass its checks.' : `has an error on line ${line}.`}`)];
}

// Why the last choice was not taken, where its row or its button (wsRemoveAt) does not show: named,
// above another step's settings (key: the step whose details show) or "Where you act" (null).
function fmNoteApart(shown: WfShown, key: string | null): HTMLElement[] {
  if (fm.note === null || (key !== null && (fm.note.at === wsRemoveAt(key) || fmPlace(shown, fm.note.at)?.key === key))) {
    return [];
  }
  const note = el('p', 'fm-note err-text', `${fm.note.name}: ${fm.note.text}`);
  note.setAttribute('role', 'status');
  return [note];
}

const fmRow = (at: string): HTMLElement | undefined => [...byId('workflow').querySelectorAll<HTMLElement>('.wf-inspector dd')].find((node) => node.dataset.wf === `row:${at}`);
const fmControl = (at: string, used: string): HTMLButtonElement | HTMLInputElement | undefined => [...fmRow(at)?.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input') ?? []].find((node) => node.dataset.wf === used);

// The focus in a value's row: the pressed button, else its first control, else the row itself.
function fmFocus(row: HTMLElement): void {
  const usable = fmOff() ? [] : [...row.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')].filter((node) => !node.disabled);
  (usable.find((node) => node.getAttribute('aria-pressed') === 'true') ?? usable[0] ?? row).focus({ preventScroll: true });
}

// A value clicked on the rail: its step selected, its row brought into view and focused; Escape there
// leads back to it (workflowEscape).
function fmGo(key: string, at: string): void {
  selectWorkflowStep(key);
  fm.from = { key, at };
  const row = fmRow(at);
  if (row !== undefined) {
    row.scrollIntoView({ block: 'nearest' });
    fmFocus(row);
  }
}

// How far the page and its parts are scrolled now, as what scrolls them there again once they were
// drawn anew.
function fmScrolled(): () => void {
  const page = byId('workflow');
  const kept = ['.form2', '.wf-inspector', '.wf-yaml', '.fm-changes'].map((name): [string, number] => [name, page.querySelector(name)?.scrollTop ?? 0]);
  return () => {
    for (const [name, top] of kept) {
      const node = page.querySelector(name);
      if (node !== null) {
        node.scrollTop = top;
      }
    }
  };
}

// The view drawn again where it shows, scrolled as it was. The YAML
// view's text stays where it is (renderWorkflow); where its cursor was put on another line, that comes
// into view.
function fmDraw(): void {
  if (ui.screen !== 'workflow') {
    return;
  }
  const scrollBack = fmScrolled();
  renderWorkflow();
  scrollBack();
  yamlReveal();
}

// A text that passes the check, with its projection and the places of its lines.
type FmChecked = { content: string } & Pick<Extract<EdCheck, { valid: true }>, 'projection' | 'places'>;
// back: whether the change gave the workspace's own value back.
type FmChanged = { draft: EdDraft; fresh: boolean; back: boolean; answer: FmChecked | null };

// What the check is asked to change in the text first, one of the three at most: a value, a step to add
// right after another one, or the ID of a step to remove.
type FmEdit = { change?: { at: string; value: WpItem['value'] }; add?: { after: string; id: string; skill: string }; remove?: string };

// One question to the check: the text it passes with, or why it is not taken.
async function fmAsk(workspace: string, body: { content: string } & FmEdit): Promise<FmChecked | string> {
  let answer: WorkflowOverlayPreview;
  let arrived = false;
  try {
    const found = await edAnswer(post(`${overlayPath(workspace)}/validate`, body));
    arrived = true;
    answer = wfCheck(found, workspace);
  } catch (error) {
    return error instanceof ActionError ? error.message : `${edNoAnswer(arrived, error)}. Choose again.`;
  }
  return answer.valid ? { content: answer.content ?? body.content, projection: answer.projection, places: answer.places } : answer.diagnostic.message;
}

// What a change of the workspace's file starts from: a draft with its projection; fresh: read for it.
type FmBase = { draft: EdDraft; now: WfShown; fresh: boolean };
// The draft there is (fmHeld), where it passed its check; undefined: the file is to be read (fmBase).
function fmPassed(): FmBase | undefined {
  const draft = fmHeld();
  return draft?.check?.valid === true ? { draft, now: draft.check.projection, fresh: false } : undefined;
}

// The file as it is now, read with its check. A string says why there is none; undefined: the change was
// dropped meanwhile.
async function fmBase(workspace: string, run: number): Promise<FmBase | string | undefined> {
  let found: WorkflowOverlaySource;
  try {
    found = wfSource(await edAnswer(getText(overlayPath(workspace))), workspace);
  } catch (error) {
    return `The workflow file could not be read (${errorMessage(error)}).`;
  }
  if (run !== fm.run) {
    return undefined;
  }
  const draft = edNewDraft(found);
  if (draft.check === null) {
    // The read could not check it: asked again, which says why where it fails too.
    const asRead = await fmAsk(workspace, { content: draft.text });
    if (typeof asRead === 'string') {
      return asRead;
    }
    draft.check = { valid: true, projection: asRead.projection, places: asRead.places };
    draft.was = draft.check;
    draft.base = asRead.projection;
  } else if (!draft.check.valid) {
    return draft.check.diagnostic.message;
  }
  return run !== fm.run ? undefined : { draft, now: draft.check.projection, fresh: true };
}

// The draft (fmPassed, fmBase) with one value changed (null: given back), not applied yet. answer null: the value
// is in force there already. A string says why it is not taken; undefined: the choice was dropped meanwhile.
async function fmChange(workspace: string, at: string, value: WpItem['value'], run: number): Promise<FmChanged | string | undefined> {
  const dropped = (): boolean => run !== fm.run;
  const base = fmPassed() ?? await fmBase(workspace, run);
  if (base === undefined || typeof base === 'string') {
    return base;
  }
  const { draft, now, fresh } = base;
  const place = fmPlace(now, at);
  const taken = (answer: FmChecked | null, back = false): FmChanged => ({ draft, fresh, back, answer });
  if (value !== null && place?.value.item.value === value) {
    return taken(null);
  }
  const choice = now.choices?.[at];
  const ask = (to: WpItem['value']): Promise<FmChecked | string> => fmAsk(workspace, { content: draft.text, change: { at, value: to } });
  // The value that holds without the own one gives the own one back.
  let next = place?.own === true && choice?.below.value === value ? null : value;
  let answer = await ask(next);
  if (next !== value && typeof answer !== 'string' && fmPlace(answer.projection, at)?.value.item.value !== value) {
    // The file underneath has another value by now: the one chosen is stated.
    if (dropped()) {
      return undefined;
    }
    next = value;
    answer = await ask(next);
  }
  if (typeof answer === 'string') {
    return answer;
  }
  // A name that is not shown is known by its mark, which only the answer has: the one in force is no
  // choice, however the file writes it, and the one underneath gives the own one back.
  const mark = value === null ? undefined : fmPlace(answer.projection, at)?.mark;
  if (mark !== undefined && mark === place?.mark) {
    return taken(null);
  }
  if (mark !== undefined && mark === choice?.below_mark && place?.own === true) {
    if (dropped()) {
      return undefined;
    }
    const back = await ask(null);
    if (typeof back === 'string') {
      return back;
    }
    // As above: only while that name is the one underneath.
    if (fmPlace(back.projection, at)?.mark === mark) {
      next = null;
      answer = back;
    }
  }
  return answer.content === draft.text ? taken(null) : taken(answer, next === null);
}

// A change taken: the draft's text and projection together. A draft without unsaved changes (edDirty)
// goes, and the page is to be read again (true; the caller's part): the file may have changed since
// the draft read it. Where the text itself shows it stays until that read brings the next one. fresh:
// the file was read for this choice, so a draft without changes that was left goes too; its text is
// older.
function fmApply(workspace: string, { draft, fresh, answer }: FmChanged): boolean {
  if (fresh) {
    wf.selection = draft.base;
    ed.drafts.delete(workspace);
  }
  if (answer === null) {
    return false;
  }
  edPut(draft, answer.content);
  draft.check = { valid: true, projection: answer.projection, places: answer.places };
  draft.seen = answer.projection;
  if (edDirty(draft) || edOpen()) {
    ed.drafts.set(workspace, draft);
  } else {
    ed.drafts.delete(workspace);
  }
  return !edDirty(draft);
}

// The end of a change, taken or refused: the page read again where fmApply said so, else drawn, with
// what waited for the change going on. used: the control, by its data-wf. Whether the person moved the
// focus off it meanwhile; undefined: the page shows something else by now.
async function fmFinish(again: boolean, used: string): Promise<boolean | undefined> {
  if (again) {
    // The change is under way until this read is done: the steps stay as drawn, their controls off and
    // the focus where it is.
    const read = loadWorkflowView(true);
    const { load } = wf;
    await read;
    if (load !== wf.load || ui.screen !== 'workflow') {
      return undefined;
    }
  }
  const active = document.activeElement;
  const moved = active !== null && active !== document.body && !(hasDataset(active) && active.dataset?.wf === used);
  if (!again) {
    fm.busy = null;
    if (edOpen() && edDraft() === undefined) {
      // The view was opened meanwhile, and left the file to the change.
      void edLoad();
    }
    fmDraw();
    void edFollow();
  }
  return moved;
}

// A value chosen, or given back with null; used: the control, by its data-wf; typed: a name from the
// field, which is told when it is in force already.
async function fmChoose(at: string, value: WpItem['value'], used: string, typed = false): Promise<void> {
  const workspace = wf.workspace;
  const shown = wfShown();
  const place = shown === null ? undefined : fmPlace(shown, at);
  if (workspace === null || shown === null || place === undefined || !fmChoosable(shown, at) || fmOff()) {
    return;
  }
  const inForce = value !== null && place.value.item.value === value;
  if (inForce && !typed) {
    return;
  }
  const say = (text: string): void => {
    fm.note = { at, name: `${place.name}, ${place.value.label}`, text: `Not changed. ${text}` };
  };
  const already = 'This value is in force already.';
  fmDrop();
  edArm(false);
  if (inForce) {
    say(already);
    fmDraw();
    return;
  }
  const { run } = fm;
  const typedKey = fmTypedKey(at);
  fm.busy = { at, used };
  const cursor = yamlMark();
  // Not every browser focuses a button that is clicked.
  fmControl(at, used)?.focus({ preventScroll: true });
  fmDraw();
  const changed = await fmChange(workspace, at, value, run);
  if (changed === undefined || run !== fm.run) {
    return;
  }
  let again = false;
  if (typeof changed === 'string') {
    say(changed);
  } else {
    again = fmApply(workspace, changed);
    if (changed.answer === null && typed) {
      say(already);
    } else if (typed) {
      fm.typed.delete(typedKey);
    }
    if (changed.answer !== null) {
      yamlChanged(at, changed.back, cursor);
    }
  }
  if (await fmFinish(again, used) !== false) {
    return;
  }
  const row = fmRow(at);
  if (row === undefined) {
    // The page read again may have no such value any more, or no answer.
    byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus({ preventScroll: true });
    return;
  }
  // A value given back leads to the one in force, however it was given back: the field a name was
  // typed in is empty now.
  const control = typeof changed !== 'string' && changed.back ? undefined : fmControl(at, used);
  if (control !== undefined && !control.disabled) {
    control.focus({ preventScroll: true });
  } else {
    fmFocus(row);
  }
}

// A value with its origin as the bar says it: no setting's name and no file of Codex's. Where the
// file changed states a null, the value is another's, and the words say that the file asks for it.
function fmBarWords({ own, value: { codex, field, item } }: FmPlace): string {
  const words = wpItemWords(codex, field, item);
  const from = item.from === 'task_check' ? WP_AS_CHECK : item.value === null ? null : item.from === 'setting' ? WF_FACTORY_SET : item.from === 'default' ? WF_FACTORY_OWN : item.from === 'workspaces.json' ? 'from workspaces.json' : wfFileWords(item.from);
  return `${from === null ? words : `${words} · ${from}`}${own && item.from !== ED_TARGET.source ? `, as ${wpAll() ? 'the shared' : 'this workspace\'s'} file says` : ''}`;
}

// A line for each value that differs between the saved file and the draft, the planning's first as
// on the rail, then one for each step that only one of them has, without its values, then the other
// steps' values. A value that a step takes from the plan check before and after has none, as the plan
// check's own line says it, unless the file's null for it came or went. Two names that are not shown read
// alike: the new one is then "another". For all workspaces a value's line ends with who gets it (wpReach).
function fmChanges(before: WfShown, now: WfShown): string[] {
  const places = Object.keys(now.choices ?? {});
  const values = (of: readonly string[]): string[] => of.flatMap((at) => {
    const [old, next] = [fmPlace(before, at), fmPlace(now, at)];
    if (old === undefined || next === undefined || fmSame(old, next) || (old.own === next.own && [old, next].every(({ value }) => value.item.from === 'task_check'))) {
      return [];
    }
    const [from, to, reach] = [fmBarWords(old), fmBarWords(next), wpReach(now, at)];
    return [`${next.name}, ${next.value.label}: ${from} → ${from === to ? 'another ' : ''}${to}${reach === null ? '' : `. ${reach}`}`];
  });
  const only = (word: string, here: WfShown, there: WfShown): string[] => wpSteps(here).flatMap((step) => (
    wpSteps(there).some((other) => other.id === step.id) ? [] : [`${word}: ${wpStepWords(step).name}`]));
  return [...values(places.filter((at) => at.startsWith('planning.'))), ...only('Added', now, before), ...only('Removed', before, now), ...values(places.filter((at) => !at.startsWith('planning.')))];
}

// Save from the bar, which takes the focus while its buttons are off and after they went.
function fmSave(): void {
  byId('workflow').querySelector<HTMLElement>('.fm-bar')?.focus({ preventScroll: true });
  void edSave();
}

// The focus put on Back while something is read, to go on from there (fmReturn).
function fmWaitOnBack(): void {
  fm.returning = true;
  byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus();
}

// The focus that waits on Back goes to the name of the step selected, once the page is read and, where
// only a draft has that step, checked (wf.wanted); in the comparison to the open cell; in the YAML view to the text at its cursor, once the
// file is read and checked. Where the person moved it, it stays.
function fmReturn(): void {
  const draft = edDraft();
  if (edOpen() ? ed.loading || (draft !== undefined && draft.check === null && draft.checkError === null) : wf.step === null && wf.wanted !== null) {
    return;
  }
  const active = document.activeElement;
  if (fm.returning && active !== null && hasDataset(active) && active.dataset?.wf === 'back') {
    if (edOpen()) {
      yamlFocus();
    } else if (cwShows()) {
      cwFocus(cw.open);
    } else if (wf.step !== null) {
      wfStepButton(wf.step)?.focus({ preventScroll: true });
    }
  }
  fm.returning = false;
}

// Reload in the place of "Undo all", for a draft that only a new read of the file can go on from.
function fmReloadButton(draft: EdDraft): HTMLButtonElement {
  const node = button(`btn${draft.conflict || ed.armed ? ' primary' : ''}`, ed.armed ? 'Click again to discard' : 'Reload', { wf: 'reload' });
  node.setAttribute('title', 'Discards your changes and reads the saved file again. Click twice.');
  node.disabled = draft.saving;
  node.addEventListener('click', () => {
    if (edReload()) {
      fmWaitOnBack();
    }
  });
  return node;
}

// The bar's button for what the text was before or after "Undo all", with the focus on the bar then.
function fmUndoButton(text: string, name: string, run: () => void): HTMLButtonElement {
  const node = button('btn', text, { wf: name });
  node.addEventListener('click', () => {
    run();
    byId('workflow').querySelector<HTMLElement>('.fm-bar')?.focus({ preventScroll: true });
  });
  return node;
}

// The bar under every view: while the draft has unsaved changes what they are or the error of the
// text, the state of its check or of Save, what runs with them, and the buttons; after "Undo all" the
// way back, until the next change; after a Save that it is saved, until then too; in each of these but
// "Undo all", and alone, that a step was removed, with the way back (wsGoneNodes); else none.
function fmBar(): HTMLElement[] {
  if (wf.error !== null || wf.selection === null || wf.workspace === null) {
    return [];
  }
  const draft = fmDraft();
  const undone = ed.undone?.workspace === wf.workspace;
  const gone = wsGoneNodes();
  if (draft === undefined && fm.saved !== wf.workspace && !undone && gone.length === 0) {
    return [];
  }
  const bar = el('div', 'composer fm-bar');
  bar.dataset.wf = 'bar';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', 'Unsaved changes');
  bar.setAttribute('tabindex', '-1');
  const file = ED_TARGET.file(wf.workspace);
  const status = (level: string, text: string): HTMLElement => {
    const line = el('p', `fm-status ${level}`, text);
    line.setAttribute('role', 'status');
    return line;
  };
  const runs = el('p', 'muted', FM_RUNS);
  if (draft === undefined && undone) {
    bar.setAttribute('aria-label', 'Changes undone');
    const back = el('div', 'acts');
    back.append(fmUndoButton('Bring them back', 'bring', edBringBack));
    bar.append(status('muted', `Your changes in ${file} are undone.`), back);
    return [bar];
  }
  if (draft === undefined) {
    const saved = fm.saved === wf.workspace;
    bar.setAttribute('aria-label', saved ? 'Saved' : 'Step removed');
    bar.append(...(saved ? [status('we-ok', `Saved ${file}.`), runs] : []), ...gone);
    return [bar];
  }
  bar.append(el('p', 'fm-title', `Unsaved changes in ${file}${draft.saved === null ? ', a new file' : ''}`));
  const before = fmSavedView(draft);
  if (draft.check?.valid === true && before !== null) {
    const lines = fmChanges(before, draft.check.projection);
    bar.append(...(lines.length === 0 ? [] : [wfLines('fm-changes', lines)]), ...(edOpen() ? [] : [el('p', 'muted', 'YAML shows every changed line.')]));
  }
  const { level, text } = edStatus(draft);
  const error = draft.check?.valid === false ? draft.check.diagnostic : null;
  const steps = error !== null && !edOpen() && wf.selection.state === 'ok' ? [el('p', 'muted', 'The steps show the saved file until it is repaired.')] : [];
  const save = button('btn primary', draft.saving ? 'Saving…' : 'Save', { wf: 'save' });
  save.disabled = !edCanSave(draft) || ed.queued === draft;
  save.addEventListener('click', fmSave);
  const undo = edLost(draft) ? fmReloadButton(draft) : fmUndoButton('Undo all', 'undo', edUndo);
  undo.disabled ||= draft.saving || fm.busy !== null;
  const buttons = el('div', 'acts');
  buttons.append(save, undo);
  if (error?.line !== undefined) {
    const go = button('btn', `Go to line ${error.line}`, { wf: 'line' });
    go.addEventListener('click', yamlToError);
    buttons.append(go);
  }
  bar.append(...gone, status(level, text), ...steps, runs, buttons);
  return [bar];
}

// A Save's answer taken over by the page: its projection is the file's now (a read under way may
// still have the file from before, so it starts again; so does the page after an invalid file, whose
// answer had no form), and the bar says it is saved. In the steps the draft goes; the text that shows
// stays. Another entry that is shown follows by a read of its own (edFollow).
function fmSaved(workspace: string, projection: WfShown): void {
  if (ui.screen !== 'workflow' || wf.workspace !== workspace) {
    return;
  }
  const again = wf.loading || wf.selection?.state === 'invalid';
  wf.selection = projection;
  if (!edOpen()) {
    ed.drafts.delete(workspace);
  }
  fm.note = null;
  fm.saved = workspace;
  ed.undone = null;
  if (again) {
    void loadWorkflowView(edOpen() || cwShows());
  } else {
    // The check that a step was waiting for ends with the draft.
    wfArrive(ed.drafts.has(workspace));
  }
}
