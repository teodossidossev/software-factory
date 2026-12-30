// workflow-form.js, workflow form controls and the draft changes bar for workspace and shared settings.
// Form choices validate the draft shown in YAML. Only Save writes it to disk.
'use strict';

const FM_RUNS = 'Jobs, plan checks and plan revisions that start after Save take these values; running ones keep theirs. A plan revision that these values no longer allow stops.';
// The server hides model names that may be paths. Keep its placeholder out of the choices.
const FM_NOT_SHOWN = '<may be a path: not shown>';

// The run number invalidates pending answers. Typed names are keyed by workspace and path.
// The rail button that opened the details is kept for Escape.
const fm: {
  run: number;
  busy: { at: string; used: string } | null;
  note: { at: string; name: string; text: string } | null;
  typed: Map<string, string>;
  saved: string | null;
  returning: boolean;
  from: { key: string; at: string } | null;
} = { run: 0, busy: null, note: null, typed: new Map(), saved: null, returning: false, from: null };

// A page refresh can cancel a choice without clearing the Save confirmation.
function fmStop(): void {
  fm.run += 1;
  fm.busy = null;
  fm.note = null;
  fm.returning = false;
}
function fmDrop(): void {
  fmStop();
  fm.saved = null;
}

// Use the displayed workspace. A comparison column can show a different draft from the editor.
function fmDraft(): EdDraft | undefined {
  const draft = wf.workspace === null ? undefined : ed.drafts.get(wf.workspace);
  return draft !== undefined && edDirty(draft) ? draft : undefined;
}

// The edited file can own an explicit null even when the effective value is inherited.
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

// Use the draft's saved projection as the baseline. Use the page's read if none was recorded.
const fmSavedView = (draft: EdDraft): WfShown | null => draft.base ?? (wf.selection?.state === 'ok' ? wf.selection : null);

const fmSame = (one: FmPlace, other: FmPlace): boolean => one.own === other.own && one.mark === other.mark && one.value.item.value === other.value.item.value && one.value.item.from === other.value.item.from && one.value.item.setting === other.value.item.setting;

function fmMark(shown: WfShown, at: string): { own: boolean; mark: string } {
  const place = fmPlace(shown, at);
  const draft = fmDraft();
  const saved = draft?.check?.valid === true && draft.check.projection === shown ? fmSavedView(draft) : null;
  const before = saved === null ? undefined : fmPlace(saved, at);
  const unsaved = saved !== null && place !== undefined && (before === undefined || !fmSame(place, before));
  const own = place?.own === true && !wpAll();
  return { own, mark: [...(own ? ['only here'] : []), ...(unsaved ? ['not saved'] : [])].join(', ') };
}

const fmHeld = (): EdDraft | undefined => (edOpen() ? edDraft() : fmDraft());

// While YAML is being checked, keep the last preview's controls visible and disabled.
function fmEditable(shown: WfShown): boolean {
  const draft = fmHeld();
  return wf.canEdit && wf.form !== null && shown.choices !== undefined
    && (draft === undefined ? !edOpen() : draft.check?.valid === true || (edOpen() && draft.check === null && draft.seen === shown));
}
const fmChoosable = (shown: WfShown, at: string): boolean => fmEditable(shown) && Object.hasOwn(shown.choices!, at);
const fmWaits = (): boolean => fm.busy !== null || (ed.workspace === wf.workspace && edDraft()?.saving === true) || fmFirstShared();
const fmOff = (): boolean => fmWaits() || (cwShows() && wf.loading) || (edOpen() && (edDraft()?.check === null || edTextHeld(edDraft()) !== null));
// Wait for the first shared save when the workspace has neither a settings file nor a dirty draft.
// That save can change the YAML the workspace starts from.
function fmFirstShared(): boolean {
  const shared = ed.drafts.get(WP_ALL);
  return shared?.saving === true && shared.saved === null && !wpAll() && fmDraft() === undefined && wf.selection?.state === 'ok' && !wf.selection.overlay;
}

const fmIsField = (node: Element | null): node is HTMLInputElement => node?.tagName === 'INPUT';

// Keep the control that started the check focusable. The edit handlers guard against reuse.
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

function fmNames(shown: WfShown, agent: 'claude' | 'codex'): string[] {
  const names = Object.entries(shown.choices ?? {}).filter(([at, choice]) => choice.agent === agent && at.endsWith('.model'))
    .flatMap(([at, choice]) => [fmPlace(shown, at)?.value.item.value, choice.below.value]);
  return [...new Set([...wf.form!.models[agent], ...names, agent === 'codex' ? wf.codex.model.value : null])]
    .filter((name): name is string => typeof name === 'string' && name !== FM_NOT_SHOWN).sort();
}

const fmTypedKey = (at: string): string => `${wf.workspace ?? ''} ${at}`;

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

// Identify rows by YAML path because labels can repeat. The YAML cursor uses data-at.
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

function fmLocked(shown: WfShown, rows: readonly WfSettingRow[]): HTMLElement[] {
  const check = edOpen() ? undefined : fmDraft()?.check;
  if (check?.valid !== false || !rows.some(([, , at]) => at !== undefined && shown.choices !== undefined && Object.hasOwn(shown.choices, at))) {
    return [];
  }
  const { line } = check.diagnostic;
  return [el('p', 'err-text fm-note', `These values cannot be changed now: ${ED_TARGET.file(wf.workspace ?? '')} ${line === undefined ? 'does not pass its checks.' : `has an error on line ${line}.`}`)];
}

// A null key means the inspector is showing “Choose a step”.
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

function fmFocus(row: HTMLElement): void {
  const usable = fmOff() ? [] : [...row.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')].filter((node) => !node.disabled);
  (usable.find((node) => node.getAttribute('aria-pressed') === 'true') ?? usable[0] ?? row).focus({ preventScroll: true });
}

function fmGo(key: string, at: string): void {
  selectWorkflowStep(key);
  fm.from = { key, at };
  const row = fmRow(at);
  if (row !== undefined) {
    row.scrollIntoView({ block: 'nearest' });
    fmFocus(row);
  }
}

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

// Restore panel scroll before revealing a cursor moved by the edit.
function fmDraw(): void {
  if (ui.screen !== 'workflow') {
    return;
  }
  const scrollBack = fmScrolled();
  renderWorkflow();
  scrollBack();
  yamlReveal();
  wfRevealCompared();
}

type FmChecked = { content: string } & Pick<Extract<EdCheck, { valid: true }>, 'projection' | 'places'>;
// Back means the edit removed the override and restored the inherited value.
type FmChanged = { draft: EdDraft; fresh: boolean; back: boolean; answer: FmChecked | null };

// The validator accepts at most one edit per request.
type FmEdit = { change?: { at: string; value: WpItem['value'] }; add?: ({ before: string } | { after: string }) & { id: string; skill: string }; remove?: string };

// Return validation and request failures as text so the caller can keep the draft.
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

type FmBase = { draft: EdDraft; now: WfShown; fresh: boolean };
function fmPassed(): FmBase | undefined {
  const draft = fmHeld();
  return draft?.check?.valid === true ? { draft, now: draft.check.projection, fresh: false } : undefined;
}

// A string explains a read or check failure. Undefined means the choice was superseded.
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
    // The read can return text without a check. Ask the validator for a result.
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

// Pass null to remove an override. A null answer means the draft text needs no change.
// A string explains a failure. Undefined means the choice was superseded.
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
  // Remove the override if the workspace would inherit the chosen value.
  let next = place?.own === true && choice?.below.value === value ? null : value;
  let answer = await ask(next);
  if (next !== value && typeof answer !== 'string' && fmPlace(answer.projection, at)?.value.item.value !== value) {
    // Set the choice explicitly if removing the override revealed a different value.
    if (dropped()) {
      return undefined;
    }
    next = value;
    answer = await ask(next);
  }
  if (typeof answer === 'string') {
    return answer;
  }
  // Compare hidden model names by the marks in the validation response.
  // Matching the current mark is a no-op. Matching the inherited mark may remove the override.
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
    // Drop the override only if validation confirms the inherited model is the one chosen.
    if (fmPlace(back.projection, at)?.mark === mark) {
      next = null;
      answer = back;
    }
  }
  return answer.content === draft.text ? taken(null) : taken(answer, next === null);
}

// A fresh read discards any older draft even if the choice makes no edit.
// After an edit that leaves the draft clean, the caller rereads files that may have changed.
// Keep the clean draft mounted in YAML during that read.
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

// True means focus moved away from the control.
// Undefined means the page was left or another read took over.
async function fmFinish(again: boolean, used: string): Promise<boolean | undefined> {
  if (again) {
    // Keep the choice busy and the page in place until the refresh finishes.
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
      // YAML opened during the choice and deferred its file read.
      void edLoad();
    }
    fmDraw();
    void edFollow();
  }
  return moved;
}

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
  // Some browsers leave focus unchanged when a button is clicked.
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
    wfHeading()?.focus({ preventScroll: true });
    return;
  }
  // The reset button can disappear with the override, so find a usable control on the row.
  const control = typeof changed !== 'string' && changed.back ? undefined : fmControl(at, used);
  if (control !== undefined && !control.disabled) {
    control.focus({ preventScroll: true });
  } else {
    fmFocus(row);
  }
}

// When the file explicitly asks to inherit a value, show that it made that choice.
function fmBarWords({ own, value: { codex, field, item } }: FmPlace): string {
  const words = wpItemWords(codex, field, item);
  const from = item.from === 'task_check' ? WP_AS_CHECK : item.value === null ? null : item.from === 'setting' ? WF_FACTORY_SET : item.from === 'default' ? WF_FACTORY_OWN : item.from === 'workspaces.json' ? 'from workspaces.json' : wfFileWords(item.from);
  return `${from === null ? words : `${words} · ${from}`}${own && item.from !== ED_TARGET.source ? `, as ${wpAll() ? 'the shared' : 'this workspace\'s'} file says` : ''}`;
}

// Skip duplicate plan-check changes for inheriting steps unless an override was added or removed.
// A changed value can have the same display text, for example when both names are hidden.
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

function fmSave(): void {
  byId('workflow').querySelector<HTMLElement>('.fm-bar')?.focus({ preventScroll: true });
  void edSave();
}

// A read replaces what had the focus: the page's heading keeps it until fmReturn.
function fmWaitOnBack(): void {
  fm.returning = true;
  wfHeading()?.focus();
}

// Wait for the draft check when it determines whether the wanted step exists.
// Return focus only while it is parked on the heading.
function fmReturn(): void {
  const draft = edDraft();
  if (edOpen() ? ed.loading || (draft !== undefined && draft.check === null && draft.checkError === null) : wf.step === null && wf.wanted !== null) {
    return;
  }
  const active = document.activeElement;
  if (fm.returning && active !== null && active === wfHeading()) {
    if (edOpen()) {
      yamlFocus();
    } else if (cwShows()) {
      cwFocus(cw.open);
    } else if (wf.step !== null) {
      wfStepButton(wf.step)?.focus({ preventScroll: true });
    }
  }
  fm.returning = false;
  wfeReturned();
}

const FM_RELOAD = 'Reload';
const FM_DISCARD = 'Click again to discard';
const FM_RELOAD_TITLE = 'Discards your changes and reads the saved file again. Click twice.';

function fmReloadButton(draft: EdDraft): HTMLButtonElement {
  const node = button(`btn${draft.conflict || ed.armed ? ' primary' : ''}`, ed.armed ? FM_DISCARD : FM_RELOAD, { wf: 'reload' });
  node.setAttribute('title', FM_RELOAD_TITLE);
  node.disabled = draft.saving;
  node.addEventListener('click', () => {
    if (edReload()) {
      fmWaitOnBack();
    }
  });
  return node;
}

function fmUndoButton(text: string, name: string, run: () => void): HTMLButtonElement {
  const node = button('btn', text, { wf: name });
  node.addEventListener('click', () => {
    run();
    byId('workflow').querySelector<HTMLElement>('.fm-bar')?.focus({ preventScroll: true });
  });
  return node;
}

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

// Restart an in-flight read that may return data from before the save.
// Reread after fixing an invalid file to get the form metadata.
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
    // Keep the wanted step pending while a YAML draft remains.
    wfArrive(ed.drafts.has(workspace));
  }
}
