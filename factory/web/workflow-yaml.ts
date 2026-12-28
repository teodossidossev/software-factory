// workflow-yaml.js, the Workflow page's YAML editor and read-only view.
// Keep the textarea and its numbered layer wrapped alike in app.css so the text lines up.
// Reuse the mounted textarea on redraw to preserve the browser's undo and selection.
// The functions that take a place serve the editor of an own workflow too (workflow-file-editor.ts).
'use strict';

// A textarea over its numbered layer. at is the cursor in the text, whose lines end in LF there, and
// drawn the text that the layer shows.
interface YamlPlace {
  area: HTMLTextAreaElement | null;
  layer: HTMLElement | null;
  at: number;
  drawn: string | null;
}

const wy: YamlPlace & {
  opening: boolean; // Place the cursor when the first check arrives.
  kept: boolean; // Keep the selected step until the cursor moves.
  moved: boolean;
  row: string | null;
  show: boolean;
  folds: Set<string>;
} = { area: null, layer: null, at: 0, opening: true, kept: false, moved: false, row: null, show: false, drawn: null, folds: new Set() };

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

// Record the server's default workspace in this history entry so Back can return to it.
function wfLeaveEntry(): void {
  if (wfAsked() === null && wf.workspace !== null) {
    wf.visiting = wf.workspace;
    setHash(true);
  }
}

// A link leaves the saved workspace choice alone. A comparison link ignores any step.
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

// Keep unsaved text across views. Without a dirty draft, reload an invalid workflow before editing.
// Leaving YAML can also require a reload if the file check found an error the page lacks.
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
    // Restart the comparison's quiet read so the new view can show its loading message.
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

// Without retry the button reads the settings again.
function wfInvalidCard({ message, file, line, column, problems }: WorkflowViewDiagnostic, retry?: () => void): HTMLElement {
  const at = file === null ? '' : `${file}${line === null ? '' : `:${line}${column === null ? '' : `:${column}`}`}`;
  const card = wfRetryCard([el('p', 'err-text fs13', message), el('p', 'muted fs12', `${at === '' ? '' : `First problem at ${at}. `}${problems} problem${problems === 1 ? '' : 's'}.`)], retry);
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

const yamlLf = (text: string): string => text.replace(/\r\n?/g, '\n');
// Line and column numbers start at one.
const yamlLineAt = (text: string, at: number): number => text.slice(0, at).split('\n').length;
function yamlOffset(text: string, line: number, column = 1): number {
  const lines = text.split('\n');
  const before = lines.slice(0, line - 1).reduce((sum, item) => sum + item.length + 1, 0);
  return Math.min(text.length, before + Math.min(column - 1, lines[line - 1]?.length ?? 0));
}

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

// Preserve line endings outside the edit because the textarea has normalized them to LF.
// Use CRLF in the edit if the file contains any CRLF.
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

// Keep offsets in the prefix and shift those in the suffix with the edit.
// Inside the replacement, keep the same position up to the end of the replacement.
function yamlMoved(old: string, next: string): (at: number) => number {
  const { start, end } = yamlSame(old, next);
  return (at) => (at <= start ? at : at >= old.length - end ? at + next.length - old.length : Math.min(at, next.length - end));
}

function yamlShifted(before: string, after: string): void {
  wy.at = yamlMoved(yamlLf(before), yamlLf(after))(wy.at);
}

const yamlHead = (start: number, end: number, direction: string): number => (direction === 'backward' ? start : end);

// Restore the shifted selection only if its moving end lands at the editor's cursor, at.
function yamlSet(area: HTMLTextAreaElement, text: string, at: number): void {
  const { selectionStart, selectionEnd, selectionDirection } = area;
  const moved = yamlMoved(area.value, text);
  const [start, end] = [moved(selectionStart), moved(selectionEnd)];
  // Assigning a new value starts a fresh browser undo history for the textarea.
  area.value = text;
  if (yamlHead(start, end, selectionDirection) === at) {
    area.setSelectionRange(start, end, selectionDirection);
  } else {
    area.setSelectionRange(at, at);
  }
}

// Mount a new textarea over its layer. typed runs on input, cursor after each move that the browser
// reports on the textarea.
function yamlField(place: YamlPlace, name: string, typed: () => void, cursor: () => void): HTMLElement {
  const area = el('textarea', 'wy-field');
  area.setAttribute('aria-label', name);
  for (const [attribute, value] of [['rows', '1'], ['spellcheck', 'false'], ['autocomplete', 'off'], ['autocapitalize', 'off'], ['autocorrect', 'off'], ['translate', 'no']] as const) {
    area.setAttribute(attribute, value);
  }
  area.addEventListener('input', typed);
  for (const event of ['keyup', 'click', 'select']) {
    area.addEventListener(event, cursor);
  }
  const layer = el('div', 'wy-behind');
  layer.setAttribute('aria-hidden', 'true');
  const text = el('div', 'wy-text');
  text.append(layer, area);
  Object.assign(place, { area, layer, drawn: null } satisfies Partial<YamlPlace>);
  return text;
}

// Show the text in the mounted textarea. error is the ID of what describes the fault of the text, or
// null without one.
function yamlShow(place: YamlPlace, full: string, locked: boolean, error: string | null): void {
  const { area, layer } = place;
  if (area === null) {
    return;
  }
  const text = yamlLf(full);
  if (area.value !== text) {
    yamlSet(area, text, place.at);
  }
  area.readOnly = locked;
  area.setAttribute('aria-invalid', String(error !== null));
  if (error === null) {
    area.removeAttribute('aria-describedby');
  } else {
    area.setAttribute('aria-describedby', error);
  }
  if (place.drawn !== text) {
    place.drawn = text;
    layer?.replaceChildren(yamlList('wy-layer', text));
  }
}

// Mark the line of the cursor and the one at fault, which has the message.
function yamlMarks(place: YamlPlace, error: { line?: number | null; message: string } | null): void {
  const cursor = String(yamlLineAt(place.drawn ?? '', place.at));
  for (const line of place.layer?.querySelectorAll<HTMLElement>('.wy-layer li') ?? []) {
    const wrong = error?.line != null && line.dataset.line === String(error.line);
    line.classList.toggle('cur', line.dataset.line === cursor);
    line.classList.toggle('err', wrong);
    line.querySelector('.wy-message')?.remove();
    if (wrong) {
      line.append(el('span', 'wy-message', error.message));
    }
  }
}

const yamlScroll = (place: YamlPlace): void => place.layer?.querySelector<HTMLElement>('li.cur')?.scrollIntoView({ block: 'nearest' });

// Select nothing but the place's cursor, and show its line.
function yamlPoint(place: YamlPlace): void {
  const { area, at } = place;
  if (area !== null && (area.selectionEnd !== at || area.selectionStart !== at)) {
    area.setSelectionRange(at, at);
  }
  yamlScroll(place);
}

function yamlEnter(place: YamlPlace): void {
  place.area?.focus({ preventScroll: true });
  yamlScroll(place);
}

const yamlMounted = (): boolean => wy.area !== null && byId('workflow').contains(wy.area);

function yamlOpening(): void {
  wy.opening = true;
  wy.at = 0;
  wy.kept = false;
  wy.row = null;
}

function yamlKey(place: string | null | undefined): string | null {
  const [block, id] = place?.split('.') ?? [];
  return id === undefined ? null : block === 'steps' ? id : block === 'planning' ? `plan:${id}` : null;
}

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

// On open, go to the error, the selected step, or the first step if none is selected.
// If the target has no line, start at the top.
// If the selected step has no line here, keep it selected until the cursor moves.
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

const yamlMark = (): { text: string; at: number } | null => {
  const draft = edOpen() ? edDraft() : undefined;
  return draft === undefined ? null : { text: draft.text, at: wy.at };
};

// Keep the user's cursor move during a form edit. Otherwise reveal the changed value's line.
// When resetting a value, reveal its step. With no matching line, keep the step selected.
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

function yamlReveal(): void {
  const { area } = wy;
  if (area === null || !edOpen() || !yamlMounted()) {
    return;
  }
  if (wy.moved) {
    wy.moved = false;
    yamlPoint(wy);
  }
  if (wy.show) {
    wy.show = false;
    const panel = byId('workflow').querySelector<HTMLElement>('.wf-inspector');
    if (panel !== null) {
      yamlWithin(panel, [...panel.querySelectorAll<HTMLElement>('.wy-row')]);
    }
  }
}

// Scroll only this box so revealing a panel row leaves the YAML text in place. Empty means top.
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

function yamlFocus(): void {
  if (yamlMounted()) {
    yamlEnter(wy);
  }
}

// A diagnostic has a line only when its first problem is in this file.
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

function yamlList(className: string, text: string): HTMLElement {
  const list = el('ol', className);
  // One append for each line: a saved file can have more lines than one call takes arguments.
  for (const [index, item] of text.split('\n').entries()) {
    const line = el('li');
    line.dataset.line = String(index + 1);
    line.append(el('span', 'ln', String(index + 1)), wfYamlLine(item));
    list.append(line);
  }
  return list;
}

// The link to the editor of the own workflow that the settings extend. Its ID is the name of its file:
// a file of differences has the template_id of its template.
const yamlOwnId = (file: string): string => file.slice(file.lastIndexOf('/') + 1).replace(/\.yaml$/, '');
function yamlOwnLink(): HTMLAnchorElement {
  const link = wfeLink('', 'Edit this workflow', wfLeaveEntry);
  link.dataset.wf = 'own';
  return link;
}
function yamlOwnShow(link: HTMLAnchorElement, file: string | undefined): void {
  link.hidden = file === undefined;
  if (file !== undefined) {
    wfeAim(link, wf.workspace ?? '', yamlOwnId(file));
  }
}

// Render the server's allowlisted YAML. It omits command bodies and action settings.
// Where the settings can be edited the link to an own workflow stands above the textarea.
function wfYaml(shown: WfShown): HTMLElement {
  const pane = el('section', 'wf-def');
  pane.setAttribute('aria-label', 'The whole workflow in force');
  const files = [...(shown.shared ? ['the shared settings'] : []), ...(shown.overlay ? ['the workspace overlay'] : [])];
  const template = `Read-only: template ${shown.template_id}, schema version ${shown.schema_version}, ${files.length === 0 ? `no ${wpAll() ? 'shared settings' : 'workspace overlay'}` : `with ${files.join(' and ')}`}; without command bodies, credentials or settings' values.`;
  const words = el('p', 'muted fs12', shown.own_file === undefined ? template : 'Read-only.');
  if (shown.own_file !== undefined && !wf.canEdit) {
    const link = yamlOwnLink();
    yamlOwnShow(link, shown.own_file);
    words.append(document.createTextNode(' '), link);
  }
  pane.append(words, yamlList('wf-yaml', shown.yaml.replace(/\n$/, '')));
  return pane;
}

function yamlLede(): string {
  return wf.canEdit ? 'The same settings as text. A change here shows in the steps, and a change there is written here.'
    : wf.workspace === null ? '' : wpAll() ? 'What the shared settings give, as text.' : `The workflow in force in ${wf.workspace}, as text.`;
}

function yamlHolds(draft: EdDraft): string {
  const rest = 'Everything else comes from what this file extends.';
  if (draft.saved === null) {
    return `${wpAll() ? 'There is no file for all workspaces yet.' : `${wf.workspace} has no file of its own yet.`} Save writes this one.`;
  }
  return wpAll() ? `These values hold for every workspace that does not set its own. ${rest}` : `Only what ${wf.workspace} sets apart. ${rest}`;
}

function yamlNoText(): HTMLElement[] {
  const card = el('div', 'card2');
  if (ed.loadError === null) {
    card.append(el('p', 'muted fs13', ED_READING));
    return [card];
  }
  card.append(el('p', 'err-text fs13', edUnread(ed.loadError)), yamlRetry(false));
  return [card];
}

// With keep, leave the current text on screen until the read succeeds.
function yamlRetry(keep: boolean): HTMLButtonElement {
  const retry = button('btn', 'Retry', { wf: 'retry' });
  retry.addEventListener('click', () => {
    void edLoad(keep);
    fmWaitOnBack();
  });
  return retry;
}

function yamlBody(): HTMLElement[] {
  wy.area = null;
  wy.layer = null;
  wy.drawn = null;
  if (edDraft() === undefined) {
    return yamlNoText();
  }
  const name = ED_TARGET.file(wf.workspace ?? '');
  const text = yamlField(wy, name, yamlInput, yamlCursor);
  wy.area!.dataset.wf = 'text';
  const held = el('p', 'wy-held muted fs12');
  held.setAttribute('role', 'status');
  const again = el('div', 'wy-again');
  again.append(yamlRetry(true));
  const file = el('section', 'wy-file');
  file.setAttribute('aria-label', name);
  const head = el('div', 'wf-ihead');
  const title = el('h3', '', name);
  const own = yamlOwnLink();
  own.hidden = true;
  // The rules for the box's own title and paragraphs do not reach into this row.
  head.style.setProperty('padding', '0 12px');
  title.style.setProperty('margin', '0');
  own.style.setProperty('flex', 'none');
  own.style.setProperty('font-size', '13px');
  head.append(title, own);
  file.append(head, el('p', 'wy-holds muted fs12'), held, again, text);
  const main = el('div', 'wf-main');
  const panel = el('aside', 'wf-inspector');
  panel.id = 'wy-panel';
  main.append(file, panel);
  return [main, yamlFold('lines', 'Changed lines'), yamlFold('whole', 'The whole workflow in force')];
}

function yamlReadOnly(shown: WfShown): HTMLElement {
  const main = el('div', 'wf-main');
  main.append(wfYaml(shown), el('aside', 'wf-inspector'));
  return main;
}

function yamlFill(): void {
  const draft = edDraft();
  if (wy.area === null || draft === undefined) {
    return;
  }
  const page = byId('workflow');
  const waits = edTextHeld(draft);
  yamlShow(wy, draft.text, edLocked(draft), draft.failed === null ? null : 'wy-panel');
  yamlLines();
  // The page keeps its last passing projection while a draft is checked or fails.
  const own = page.querySelector<HTMLAnchorElement>('.wy-file [data-wf="own"]');
  if (own !== null) {
    yamlOwnShow(own, wfShown()?.own_file);
  }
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

function yamlLines(): void {
  const draft = edDraft();
  yamlMarks(wy, draft?.check?.valid === false ? draft.check.diagnostic : null);
}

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

// Use the last passing projection while a new check is pending. A known error takes precedence.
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
    // Lines inside a multiline value highlight that value's row.
    const { at } = node.dataset;
    node.classList.toggle('wy-row', at !== undefined && wy.row !== null && (wy.row === at || wy.row.startsWith(`${at}.`)));
  }
}
