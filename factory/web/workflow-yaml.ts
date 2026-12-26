// workflow-yaml.js, the dashboard's script right after workflow-form.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-yaml.ts into dist/web/: the Workflow page's YAML view, the
// file of the workspace shown (or of all workspaces) as text in the place of the rail. The text is the
// draft's, which the steps show too (workflow-editor.js); here is what it is drawn with.
//
// The text stands in one field that grows with it. A layer behind the field draws the same letters at
// the same places with the numbers of the lines, the keys marked, the line of the cursor and the line of
// an error with its message; the field's own letters are transparent. Both wrap alike by their styles
// alone (.wy-text and what is in it, in app.css), so nothing is measured. While the view is open the field stays in the
// page through every drawing, with its cursor, its selection and the browser's undo; a text put into it
// by the page (a choice, "Undo all") starts that undo anew.
//
// The panel beside it follows the cursor: the check of the text says which place each line belongs to
// (places), and the line of a step or a planning stage selects that step, with its controls and the row
// of the line's own value marked. Any other line selects none. On an error the panel has its message.
// Under both, two folds: the changed lines, and the whole workflow in force as read-only text, which
// somebody who cannot edit has in the place of the text. First come the page's address, which names the view, and
// the change from one of the three views to another (workflow-view.js draws the buttons). Every string of the answers is set as text. A classic
// script, loaded in order with defer, sharing the page's globals with the others. This file has no
// import or export on purpose: the compiler keeps it a script, so its top-level names stay the page's
// globals.
'use strict';

// The view: the field while it is in the page, the cursor's place in its text, whether that is still to
// be found because the view just opened on a text (opening), whether the step chosen stays until the
// cursor moves because no line of the text is its (kept), whether the page put the cursor somewhere that
// is to come into view (moved), the place of the cursor's line and whether its row is to come into view
// (show), the text the layer was drawn from, and the folds that are open.
const wy: {
  area: HTMLTextAreaElement | null;
  at: number;
  opening: boolean;
  kept: boolean;
  moved: boolean;
  row: string | null;
  show: boolean;
  drawn: string | null;
  folds: Set<string>;
} = { area: null, at: 0, opening: true, kept: false, moved: false, row: null, show: false, drawn: null, folds: new Set() };

// ---------- The three views and their address ----------

// The page's address after #workflow: the entry it shows, once one is chosen, remembered or named by an
// address, the view but for the steps, and the step that an address named (wf.linked).
function workflowQuery(): string {
  const params = new URLSearchParams();
  const asked = wfAsked();
  if (asked !== null) {
    params.set('ws', asked);
  }
  if (wf.view !== 'steps') {
    params.set('view', wf.view);
  }
  if (wf.linked !== null) {
    params.set('step', wf.linked);
  }
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

// The first choice of an entry or a view: the history entry left says the workspace it showed, also where
// nobody had chosen it, so that Back leads there.
function wfLeaveEntry(): void {
  if (wfAsked() === null && wf.workspace !== null) {
    wf.visiting = wf.workspace;
    setHash(true);
  }
}

// The page at such an address, opened or, where it is open, turned to it. The choice remembered stays.
// Where the page knows that there is one workspace alone, the comparison's address leads to the steps;
// before its first answer that decides (cwTaken). A step that the address names is opened as at a change
// of workspace, also where that stays the same; the comparison's address names none.
function readWorkflowQuery(query: string): void {
  const params = new URLSearchParams(query);
  const visiting = params.get('ws') || null;
  const named = params.get('view');
  const step = named === 'compare' ? null : params.get('step') || null;
  const view = named === 'yaml' || (named === 'compare' && (ui.screen !== 'workflow' || wf.workspaces.length === 0 || cwOffered())) ? named : 'steps';
  if (ui.screen !== 'workflow') {
    openWorkflow(step, visiting, view, true, step);
    return;
  }
  ui.pending = false;
  const before = wfAsked();
  wf.visiting = visiting;
  wf.linked = step;
  const asked = wfAsked();
  if (step !== null || (asked !== before && asked !== wf.workspace)) {
    wf.view = view;
    wfTurn(asked, step);
  } else {
    wfShow(view, false);
  }
  setHash(true);
}

// Another view of the same entry, its draft and its step; chosen: by its button, which keeps the
// focus and makes a history entry. The YAML view reads the file unless there are unsaved changes (or a
// choice under way, which brings its text), after the page where that has the file's error; the other
// two read the page again where the text showed an error the page does not know of; and the comparison
// reads the other workspaces each time.
function wfShow(view: typeof wf.view, chosen = true): void {
  if (wf.view === view) {
    return;
  }
  if (chosen) {
    wfLeaveEntry();
  }
  const compared = wf.view === 'compare';
  wf.view = view;
  cwOpening();
  if (chosen) {
    wf.linked = null;
    setHash();
  }
  const draft = edDraft();
  const kept = draft !== undefined && edDirty(draft);
  const invalid = wf.selection?.state === 'invalid';
  if (compared && wf.loading && wf.selection !== null) {
    // The comparison stays as drawn, with its controls off, while the page is read: the other views begin
    // that read anew, as one of their own.
    void loadWorkflowView();
  } else if (wf.loading || wf.selection === null) {
    if (!wf.loading) {
      cwRead();
    }
    renderWorkflow();
  } else if (!edOpen()) {
    if (view !== 'yaml' && !kept && draft?.check?.valid === false && !invalid) {
      void loadWorkflowView();
    } else {
      wf.wanted = kept && draft.check === null && wf.inspector ? wf.step : null;
      cwRead();
      renderWorkflow();
      wfSync(true);
    }
  } else if (kept) {
    yamlOpening();
    edArrive(draft.check === null);
  } else if (invalid) {
    void loadWorkflowView();
  } else if (fm.busy === null) {
    void edLoad();
  } else {
    yamlOpening();
    ed.drafts.delete(ed.workspace ?? '');
    renderWorkflow();
  }
  if (chosen) {
    byId('workflow').querySelector<HTMLElement>(`[data-wf="${view}"]`)?.focus({ preventScroll: true });
  }
}

// The card of a workflow that does not load, with the way to the error's line where that is in the file
// the page changes and the text there is the file's.
function wfInvalidCard({ message, file, line, column, problems }: WorkflowViewDiagnostic): HTMLElement {
  const at = file === null ? '' : `${file}${line === null ? '' : `:${line}${column === null ? '' : `:${column}`}`}`;
  const card = wfRetryCard(el('p', 'err-text fs13', message), el('p', 'muted fs12', `${at === '' ? '' : `First problem at ${at}. `}${problems} problem${problems === 1 ? '' : 's'}.`));
  if (wf.canEdit && wf.view === 'steps' && line !== null && file === ED_TARGET.file(wf.workspace ?? '') && fmDraft() === undefined) {
    const go = button('btn', `Go to line ${line}`, { wf: 'saved-line' });
    go.addEventListener('click', () => {
      wfShow('yaml');
      fmWaitOnBack();
    });
    const row = el('div', 'wy-buttons');
    row.append(card.querySelector<HTMLElement>('[data-wf="retry"]')!, go);
    card.append(row);
  }
  return card;
}

// ---------- The text and its lines ----------

// A text as a field holds it: every line end one \n.
const yamlLf = (text: string): string => text.replace(/\r\n?/g, '\n');
// The line of a place in such a text, counted from one, and the place where a line starts, or a column of it.
const yamlLineAt = (text: string, at: number): number => text.slice(0, at).split('\n').length;
function yamlOffset(text: string, line: number, column = 1): number {
  const lines = text.split('\n');
  const before = lines.slice(0, line - 1).reduce((sum, item) => sum + item.length + 1, 0);
  return Math.min(text.length, before + Math.min(column - 1, lines[line - 1]?.length ?? 0));
}

// How far two texts are the same from their start and, after that, from their end.
function yamlSame(one: string, other: string): { start: number; end: number } {
  const most = Math.min(one.length, other.length);
  let start = 0;
  while (start < most && one[start] === other[start]) {
    start += 1;
  }
  let end = 0;
  while (end < most - start && one[one.length - 1 - end] === other[other.length - 1 - end]) {
    end += 1;
  }
  return { start, end };
}

// The draft's text after the field has another one: only what was typed differs, so the line ends of
// every other line stay as the file has them; what was typed gets the file's.
function yamlTyped(text: string, value: string): string {
  const before = yamlLf(text);
  if (before === text) {
    return value;
  }
  const { start, end } = yamlSame(before, value);
  const place = (count: number): number => {
    let at = 0;
    for (let index = 0; index < count; index += 1) {
      at += text[at] === '\r' && text[at + 1] === '\n' ? 2 : 1;
    }
    return at;
  };
  const typed = value.slice(start, value.length - end).replaceAll('\n', text.includes('\r\n') ? '\r\n' : '\n');
  return `${text.slice(0, place(start))}${typed}${text.slice(place(before.length - end))}`;
}

// Where a place of one such text is in the next: at the same letters, or, where those were replaced, as
// far into what replaced them, at most at its end.
function yamlMoved(old: string, next: string): (at: number) => number {
  const { start, end } = yamlSame(old, next);
  return (at) => (at <= start ? at : at >= old.length - end ? at + next.length - old.length : Math.min(at, next.length - end));
}

// The cursor's place moved along with a change of the text.
function yamlShifted(before: string, after: string): void {
  wy.at = yamlMoved(yamlLf(before), yamlLf(after))(wy.at);
}

// The end of a selection that moves, which is where the cursor is.
const yamlHead = (start: number, end: number, direction: string): number => (direction === 'backward' ? start : end);

// Another text put into the field: what is selected stays selected, in its direction, while the end of
// it that moves is where the page has the cursor; else the cursor alone.
function yamlSet(area: HTMLTextAreaElement, text: string): void {
  const { selectionStart, selectionEnd, selectionDirection } = area;
  const moved = yamlMoved(area.value, text);
  const [start, end] = [moved(selectionStart), moved(selectionEnd)];
  area.value = text;
  if (yamlHead(start, end, selectionDirection) === wy.at) {
    area.setSelectionRange(start, end, selectionDirection);
  } else {
    area.setSelectionRange(wy.at, wy.at);
  }
}

// ---------- The cursor and the step it is at ----------

const yamlMounted = (): boolean => wy.area !== null && byId('workflow').contains(wy.area);

// The view shows a text anew: once its check is there the cursor is put where yamlSettled says.
function yamlOpening(): void {
  wy.opening = true;
  wy.at = 0;
  wy.kept = false;
  wy.row = null;
}

// The step or the planning stage a line's place belongs to, by its key; null: none.
function yamlKey(place: string | null | undefined): string | null {
  const [block, id] = place?.split('.') ?? [];
  return id === undefined ? null : block === 'steps' ? id : block === 'planning' ? `plan:${id}` : null;
}

// The step of the cursor's line selected, with the row of that line's value; none on another line.
function yamlFollow(): void {
  const draft = edDraft();
  if (draft?.check?.valid !== true) {
    return;
  }
  const { projection, places } = draft.check;
  const place = places[yamlLineAt(yamlLf(draft.text), wy.at) - 1] ?? null;
  const key = yamlKey(place);
  const step = key !== null && wfFind(projection, key) !== undefined ? key : null;
  if (step !== wf.step) {
    fm.note = null;
  }
  wy.show ||= place !== wy.row || step !== wf.step;
  wy.row = place;
  wf.step = step;
  wf.inspector = step !== null;
  wf.wanted = null;
}

// The check of the text that shows is there. At the opening the cursor goes to the error's line, else
// to the first line of the step chosen (none chosen: of any step), else to the top, where that step
// stays chosen until the cursor moves. Then, and after every later check, the panel is of its line.
function yamlSettled(): void {
  const draft = edDraft();
  const check = draft?.check ?? null;
  if (!edOpen() || draft === undefined || check === null) {
    return;
  }
  const text = yamlLf(draft.text);
  if (wy.opening) {
    yamlOpening();
    wy.opening = false;
    wy.moved = true;
    if (check.valid) {
      const { step } = wf;
      const line = check.places.findIndex((place) => {
        const key = yamlKey(place);
        return step !== null ? key === step : key !== null && wfFind(check.projection, key) !== undefined;
      });
      wy.at = line < 0 ? 0 : yamlOffset(text, line + 1);
      wy.kept = line < 0 && step !== null;
      wf.inspector ||= step !== null;
    } else if (check.diagnostic.line !== undefined) {
      wy.at = yamlOffset(text, check.diagnostic.line, check.diagnostic.column);
    }
  }
  if (!wy.kept) {
    yamlFollow();
  }
}

// The cursor moved in the field: its line is marked, and the panel is of that line, once the text
// passes its checks.
function yamlCursor(): void {
  const { area } = wy;
  if (area === null || !edOpen() || !yamlMounted()) {
    return;
  }
  const at = yamlHead(area.selectionStart, area.selectionEnd, area.selectionDirection);
  if (at === wy.at) {
    return;
  }
  wy.at = at;
  wy.opening = false;
  wy.kept = false;
  yamlFollow();
  yamlLines();
  wfSync();
  yamlReveal();
}
document.addEventListener('selectionchange', yamlCursor);

// Something was typed, cut or pasted: the draft takes it (edTyped), but not where it may not change now.
function yamlInput(): void {
  const { area } = wy;
  const draft = edDraft();
  if (area === null || draft === undefined) {
    return;
  }
  const at = area.selectionEnd;
  if (!edTyped(yamlTyped(draft.text, area.value))) {
    area.value = yamlLf(draft.text);
    return;
  }
  wy.at = at;
  wy.opening = false;
  wy.kept = false;
  fmDraw();
}

// The cursor before a choice of the form, for yamlChanged.
const yamlMark = (): { text: string; at: number } | null => {
  const draft = edOpen() ? edDraft() : undefined;
  return draft === undefined ? null : { text: draft.text, at: wy.at };
};

// A choice changed the value at a place: the cursor goes to its line, or, where the value was given
// back, to the first line of its step; without one it stays where it is and the step stays chosen. Where
// the person moved it meanwhile it stays at its line.
function yamlChanged(at: string, back: boolean, mark: { text: string; at: number } | null): void {
  const draft = edDraft();
  if (!edOpen() || draft?.check?.valid !== true) {
    return;
  }
  if (wy.opening || mark === null) {
    yamlSettled();
    return;
  }
  if (wy.at === yamlMoved(yamlLf(mark.text), yamlLf(draft.text))(mark.at)) {
    const { places } = draft.check;
    const line = back ? places.findIndex((place) => yamlKey(place) === yamlKey(at)) : places.indexOf(at);
    wy.moved = true;
    wy.kept = line < 0;
    if (wy.kept) {
      wy.row = null;
      return;
    }
    wy.at = yamlOffset(yamlLf(draft.text), line + 1);
  }
  if (!wy.kept) {
    yamlFollow();
  }
}

// What the page moved brought into view, after the drawing: the cursor's line, and in the panel the row
// of its value.
function yamlReveal(): void {
  const { area } = wy;
  if (area === null || !edOpen() || !yamlMounted()) {
    return;
  }
  if (wy.moved) {
    wy.moved = false;
    if (area.selectionEnd !== wy.at || area.selectionStart !== wy.at) {
      area.setSelectionRange(wy.at, wy.at);
    }
    byId('workflow').querySelector<HTMLElement>('.wy-layer li.cur')?.scrollIntoView({ block: 'nearest' });
  }
  if (wy.show) {
    wy.show = false;
    const panel = byId('workflow').querySelector<HTMLElement>('.wf-inspector');
    if (panel !== null) {
      yamlWithin(panel, [...panel.querySelectorAll<HTMLElement>('.wy-row')]);
    }
  }
}

// Nodes one under the other brought into view in the box that scrolls them, and in no other: the text
// stays where it is. None: the top.
function yamlWithin(box: HTMLElement, nodes: readonly HTMLElement[]): void {
  const [first, last] = [nodes[0], nodes.at(-1)];
  if (first === undefined || last === undefined) {
    box.scrollTop = 0;
    return;
  }
  const [outer, top, bottom] = [box.getBoundingClientRect(), first.getBoundingClientRect().top, last.getBoundingClientRect().bottom];
  if (top < outer.top || bottom > outer.bottom) {
    box.scrollTop += top - outer.top - 8;
  }
}

// The focus in the text at its cursor.
function yamlFocus(): void {
  if (wy.area === null || !yamlMounted()) {
    return;
  }
  wy.area.focus({ preventScroll: true });
  byId('workflow').querySelector<HTMLElement>('.wy-layer li.cur')?.scrollIntoView({ block: 'nearest' });
}

// "Go to line 7", and a Save of a text with an error: the YAML view with the focus in the text at the
// error; nothing where the error has no line in this file.
function yamlToError(): void {
  const draft = edDraft();
  if (draft?.check?.valid !== false || draft.check.diagnostic.line === undefined) {
    return;
  }
  const { line, column } = draft.check.diagnostic;
  wfShow('yaml');
  wy.at = yamlOffset(yamlLf(draft.text), line, column);
  wy.opening = false;
  wy.moved = true;
  fmDraw();
  yamlFocus();
}

// ---------- The drawing ----------

// A line of the YAML with its key marked: the indent and list dash, the key, the rest.
function wfYamlLine(text: string): HTMLElement {
  const code = el('code');
  const match = /^(\s*(?:- )?)([A-Za-z_][A-Za-z0-9_.-]*)(:)(.*)$/.exec(text);
  if (match === null) {
    code.textContent = text;
    return code;
  }
  code.append(document.createTextNode(match[1]!), el('span', 'wf-yk', match[2]), document.createTextNode(`${match[3]}${match[4]}`));
  return code;
}

// A list of lines, each with its number (data-line).
function yamlList(className: string, text: string): HTMLElement {
  const list = el('ol', className);
  list.append(...text.split('\n').map((item, index) => {
    const line = el('li');
    line.dataset.line = String(index + 1);
    line.append(el('span', 'ln', String(index + 1)), wfYamlLine(item));
    return line;
  }));
  return list;
}

// The whole workflow in force, read-only: the definition's lines, numbered.
function wfYaml(shown: WfShown): HTMLElement {
  const pane = el('section', 'wf-def');
  pane.setAttribute('aria-label', 'The whole workflow in force');
  const files = [...(shown.shared ? ['the shared settings'] : []), ...(shown.overlay ? ['the workspace overlay'] : [])];
  pane.append(
    el('p', 'muted fs12', `Read-only: template ${shown.template_id}, schema version ${shown.schema_version}, ${files.length === 0 ? `no ${wpAll() ? 'shared settings' : 'workspace overlay'}` : `with ${files.join(' and ')}`}; without command bodies, credentials or settings' values.`),
    yamlList('wf-yaml', shown.yaml.replace(/\n$/, '')),
  );
  return pane;
}

// The line under the title in this view.
function yamlLede(): string {
  return wf.canEdit ? 'The same settings as text. A change here shows in the steps, and a change there is written here.'
    : wf.workspace === null ? '' : wpAll() ? 'What the shared settings give, as text.' : `The workflow in force in ${wf.workspace}, as text.`;
}

// What the file holds, under its name.
function yamlHolds(draft: EdDraft): string {
  const rest = 'Everything else comes from what this file extends.';
  if (draft.saved === null) {
    return `${wpAll() ? 'There is no file for all workspaces yet.' : `${wf.workspace} has no file of its own yet.`} Save writes this one.`;
  }
  return wpAll() ? `These values hold for every workspace that does not set its own. ${rest}` : `Only what ${wf.workspace} sets apart. ${rest}`;
}

// What the page draws in the place of the rail and the panel while the file is read, or could not be.
function yamlNoText(): HTMLElement[] {
  const card = el('div', 'card2');
  if (ed.loadError === null) {
    card.append(el('p', 'muted fs13', ED_READING));
    return [card];
  }
  card.append(el('p', 'err-text fs13', edUnread(ed.loadError)), yamlRetry(false));
  return [card];
}

// Retry of the file's read; keep: with the text that shows.
function yamlRetry(keep: boolean): HTMLButtonElement {
  const retry = button('btn', 'Retry', { wf: 'retry' });
  retry.addEventListener('click', () => {
    void edLoad(keep);
    fmWaitOnBack();
  });
  return retry;
}

// The view's body for somebody who may edit: the file's card with the field over its layer, the panel
// and the folds; filled by yamlFill. A new field each time: renderWorkflow keeps the one there is.
function yamlBody(): HTMLElement[] {
  wy.area = null;
  wy.drawn = null;
  if (edDraft() === undefined) {
    return yamlNoText();
  }
  const name = ED_TARGET.file(wf.workspace ?? '');
  const area = el('textarea', 'wy-field');
  area.dataset.wf = 'text';
  area.setAttribute('aria-label', name);
  for (const [attribute, value] of [['rows', '1'], ['spellcheck', 'false'], ['autocomplete', 'off'], ['autocapitalize', 'off'], ['autocorrect', 'off'], ['translate', 'no']] as const) {
    area.setAttribute(attribute, value);
  }
  area.addEventListener('input', yamlInput);
  for (const event of ['keyup', 'click', 'select']) {
    area.addEventListener(event, yamlCursor);
  }
  wy.area = area;
  const text = el('div', 'wy-text');
  const layer = el('div', 'wy-behind');
  layer.setAttribute('aria-hidden', 'true');
  text.append(layer, area);
  const held = el('p', 'wy-held muted fs12');
  held.setAttribute('role', 'status');
  const again = el('div', 'wy-again');
  again.append(yamlRetry(true));
  const file = el('section', 'wy-file');
  file.setAttribute('aria-label', name);
  file.append(el('h3', '', name), el('p', 'wy-holds muted fs12'), held, again, text);
  const main = el('div', 'wf-main');
  const panel = el('aside', 'wf-inspector');
  panel.id = 'wy-panel';
  main.append(file, panel);
  return [main, yamlFold('lines', 'Changed lines'), yamlFold('whole', 'The whole workflow in force')];
}

// The view's body without edit access: the whole workflow in the place of the text.
function yamlReadOnly(shown: WfShown): HTMLElement {
  const main = el('div', 'wf-main');
  main.append(wfYaml(shown), el('aside', 'wf-inspector'));
  return main;
}

// The parts that follow the draft: the field where it has another text, the layer, the sentences with
// Retry and the folds. The panel is wfSync's.
function yamlFill(): void {
  const { area } = wy;
  const draft = edDraft();
  if (area === null || draft === undefined) {
    return;
  }
  const page = byId('workflow');
  const text = yamlLf(draft.text);
  if (area.value !== text) {
    yamlSet(area, text);
  }
  const waits = edTextHeld(draft);
  area.readOnly = edLocked(draft);
  const failed = draft.failed !== null;
  area.setAttribute('aria-invalid', String(failed));
  if (failed) {
    area.setAttribute('aria-describedby', 'wy-panel');
  } else {
    area.removeAttribute('aria-describedby');
  }
  if (wy.drawn !== text) {
    wy.drawn = text;
    page.querySelector('.wy-behind')?.replaceChildren(yamlList('wy-layer', text));
  }
  yamlLines();
  const [holds, held, again] = [page.querySelector('.wy-holds'), page.querySelector<HTMLElement>('.wy-held'), page.querySelector<HTMLElement>('.wy-again')];
  if (holds !== null) {
    holds.textContent = yamlHolds(draft);
  }
  if (held !== null && again !== null) {
    const unread = edTextFailed(draft);
    held.textContent = waits ?? '';
    held.hidden = waits === null;
    held.classList.toggle('muted', !unread);
    held.classList.toggle('err-text', unread);
    again.hidden = !unread;
  }
  for (const fold of page.querySelectorAll<HTMLDetailsElement>('.wy-fold')) {
    yamlFoldFill(fold, draft);
  }
}

// The marks of the layer: the cursor's line, and the line of an error with its message after the text.
function yamlLines(): void {
  const draft = edDraft();
  const error = draft?.check?.valid === false ? draft.check.diagnostic : null;
  const cursor = String(yamlLineAt(wy.drawn ?? '', wy.at));
  for (const line of byId('workflow').querySelectorAll<HTMLElement>('.wy-layer li')) {
    const wrong = error?.line !== undefined && line.dataset.line === String(error.line);
    line.classList.toggle('cur', line.dataset.line === cursor);
    line.classList.toggle('err', wrong);
    line.querySelector('.wy-message')?.remove();
    if (wrong) {
      line.append(el('span', 'wy-message', error.message));
    }
  }
}

// A fold under the text and the panel; what is in it is drawn while it is open.
function yamlFold(name: string, title: string): HTMLDetailsElement {
  const fold = el('details', 'wy-fold');
  fold.dataset.fold = name;
  fold.open = wy.folds.has(name);
  fold.append(el('summary', '', title), el('div', 'wy-foldbody'));
  fold.querySelector<HTMLElement>('summary')!.dataset.wf = `fold:${name}`;
  fold.addEventListener('toggle', () => {
    if (fold.open === wy.folds.has(name)) {
      return;
    }
    wy.folds[fold.open ? 'add' : 'delete'](name);
    const draft = edDraft();
    if (draft !== undefined) {
      yamlFoldFill(fold, draft);
      wfSync();
      const list = fold.querySelector<HTMLElement>('.wf-yaml');
      if (list !== null) {
        yamlWithin(list, [...list.querySelectorAll<HTMLElement>('li.hl')].slice(0, 1));
      }
    }
  });
  return fold;
}

function yamlFoldFill(fold: HTMLDetailsElement, draft: EdDraft): void {
  const body = fold.querySelector<HTMLElement>('.wy-foldbody')!;
  const lines = fold.dataset.fold === 'lines';
  fold.hidden = lines && !edEdited(draft);
  if (!fold.open || fold.hidden) {
    body.replaceChildren();
    return;
  }
  const shown = wfShown();
  body.replaceChildren(lines ? textDiffHtml(draft.saved ?? '', draft.text)
    : draft.failed !== null || shown === null ? el('p', 'muted fs13', 'It shows here once the text passes its checks.') : wfYaml(shown));
}

// The panel beside the text: the error of the text, whole; else the details of the step at the cursor
// with the row of its line marked, or that the line belongs to none. While the text is checked it stays
// as it is.
function yamlPanel(panel: HTMLElement, shown: WfShown | null, found: WfFound | undefined): void {
  const draft = edDraft();
  if (draft === undefined) {
    return;
  }
  if (draft.failed !== null) {
    const { line, message } = draft.failed;
    panel.setAttribute('aria-label', 'Error');
    panel.append(el('h3', '', line === undefined ? 'Error' : `Error on line ${line}`), el('p', 'err-text', message), el('p', '', 'The values show here again once it is repaired.'));
    return;
  }
  if (draft.seen === null || shown === null) {
    // The file's first check: under way, or without an answer.
    panel.setAttribute('aria-label', 'Step details');
    if (draft.checkError === null) {
      panel.append(el('p', 'muted', 'Checking the file…'));
      return;
    }
    const again = button('btn', 'Retry', { wf: 'check' });
    again.addEventListener('click', () => {
      void edCheck();
      fmWaitOnBack();
    });
    panel.append(el('p', 'err-text', `The file could not be checked (${draft.checkError}).`), again);
    return;
  }
  if (found === undefined) {
    panel.setAttribute('aria-label', 'This line');
    panel.append(el('h3', '', 'This line'), el('p', '', 'It belongs to no step. On a line of a step its values show here, and you can change them. A step that this file does not name yet is changed in Steps.'));
    return;
  }
  panel.setAttribute('aria-label', 'Step details');
  panel.append(wfHead(found), ...wfDetails(shown, found));
  for (const node of panel.querySelectorAll<HTMLElement>('dt, dd')) {
    // A line inside a value of several (a budget's) is of that value's row.
    const { at } = node.dataset;
    node.classList.toggle('wy-row', at !== undefined && wy.row !== null && (wy.row === at || wy.row.startsWith(`${at}.`)));
  }
}
