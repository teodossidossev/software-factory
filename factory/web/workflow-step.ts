// workflow-step.js, the dashboard's script right after workflow-yaml.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-step.ts into dist/web/: a step of the user's own on the
// Workflow page, by which Claude reads the change with an installed skill (its action has the handler
// skill). "Add a step" is a row of the rail after each step that the page's answer names as a place for
// one (own_step_places), only while such a step runs and the workflow has none (wsStands). It opens "New
// step" in the panel: a search over the installed skills, of which a click on one adds the step to the
// file's text. At the end of the details of a step that the file adds, whatever it does, stands "Remove
// this step", and in the bar "Bring it back", which puts the lines that the removal took back.
//
// Each of the three goes the way of a choice of the form (workflow-form.js): the draft that is held or
// read, one question to the check, which answers the new text with its projection, and nothing written
// before Save. What the check does not take leaves the draft as it was, and its message stands where the
// person acted. Every string of the answers is set as text. A classic script, loaded in order with
// defer, sharing the page's globals with the others. This file has no import or export on purpose: the
// compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// "New step": the ID of the step that the new one follows (null: it is not open), what is typed in the
// search, the skills as read (null: not read yet, or not read, with the error), and the number of the
// last read; closing it makes a new one, so an answer that comes later is dropped.
const ws: { place: string | null; query: string; skills: SkillRow[] | null; error: string | null; read: number } = { place: null, query: '', skills: null, error: null, read: 0 };

// A name that a workflow file can take, as a skill's and as a step's ID (ID_PATTERN in src/workflow-schema.ts).
const WS_ID = /^[a-z][a-z0-9_-]*$/;
// Where the note of an addition that was not taken belongs, and that of a step's removal.
const WS_NEW = 'step:new';
const wsRemoveAt = (id: string): string => `step:remove:${id}`;

const wsControl = (name: string): HTMLElement | undefined => [...byId('workflow').querySelectorAll<HTMLElement>('button[data-wf], input[data-wf]')].find((node) => node.dataset.wf === name);

// The steps after which one can be added now, by their IDs: none for whoever cannot edit, while the
// reviews are off, and where the workflow has such a step already, one that is off too. An answer that
// does not name them gives none.
function wsStands(shown: WfShown): string[] {
  const { form } = wf;
  if (!fmEditable(shown) || form?.own_step !== 'runs' || shown.nodes.some((node) => node.type === 'step' && node.action_handler === 'skill')) {
    return [];
  }
  return (form.own_step_places ?? []).filter((id) => shown.nodes.some((node) => node.type === 'step' && node.id === id));
}

// The row of "Add a step" on the rail, with the pieces of the routes that pass it.
function wsRow(place: string, name: string, pieces: readonly HTMLElement[]): HTMLElement {
  const item = el('li', 'wp-stage ws-add');
  const add = button('btn small', 'Add a step', { wf: `step:add:${place}` });
  add.setAttribute('aria-label', `Add a step after ${name}`);
  add.addEventListener('click', () => wsOpen(place));
  item.append(...pieces, add);
  return item;
}

// ---------- New step ----------

function wsOpen(place: string): void {
  wsClose();
  ws.place = place;
  wf.step = null;
  wf.inspector = false;
  wf.wanted = null;
  fm.from = null;
  fm.note = null;
  void wsRead();
  byId('workflow').querySelector<HTMLElement>('.wf-inspector')?.scrollIntoView({ block: 'nearest' });
  wsControl('step:search')?.focus({ preventScroll: true });
}

function wsClose(): void {
  ws.place = null;
  ws.query = '';
  ws.skills = null;
  ws.error = null;
  ws.read += 1;
}

// "Cancel" and Escape: back to "Add a step", with the focus on it. An addition under way is dropped, and
// what waited for its end goes on. Whether "New step" was open.
function wsCancel(): boolean {
  const { place } = ws;
  if (place === null) {
    return false;
  }
  fmStop();
  wsClose();
  fmDraw();
  void edFollow();
  (wsControl(`step:add:${place}`) ?? byId('workflow').querySelector<HTMLElement>('[data-back]'))?.focus();
  return true;
}

// The installed skills read, once each time "New step" opens and with Retry. One whose name a workflow
// file cannot take is left out.
async function wsRead(): Promise<void> {
  ws.read += 1;
  const { read } = ws;
  ws.skills = null;
  ws.error = null;
  fmDraw();
  let skills: SkillRow[] | null = null;
  let failure: string | null = null;
  try {
    skills = payload<SkillsPayload>(await edAnswer(getText('api/skills'))).skills.filter(({ name }) => WS_ID.test(name));
  } catch (error) {
    failure = errorMessage(error);
  }
  if (read !== ws.read) {
    return;
  }
  ws.skills = skills;
  ws.error = failure;
  fmDraw();
}

// What stands under the search: the skills with these words in their name or description as buttons, or
// why there is none.
function wsList(): HTMLElement[] {
  if (ws.error !== null) {
    const retry = button('btn small', 'Retry', { wf: 'step:retry' });
    retry.addEventListener('click', () => {
      void wsRead();
      wsControl('step:search')?.focus({ preventScroll: true });
    });
    return [el('p', 'err-text fs13', `The skills could not be read (${ws.error}).`), retry];
  }
  if (ws.skills === null) {
    return [el('p', 'muted fs13', 'Reading the skills…')];
  }
  if (ws.skills.length === 0) {
    return [el('p', 'muted fs13', 'No skills installed: npx skills add <source> installs one.')];
  }
  const query = ws.query.trim().toLowerCase();
  const found = ws.skills.filter(({ name, description }) => name.toLowerCase().includes(query) || description?.toLowerCase().includes(query) === true);
  if (found.length === 0) {
    return [el('p', 'muted fs13', 'No skill has these words.')];
  }
  const list = el('ul', 'ws-skills');
  for (const { name, description } of found) {
    const pick = button('ws-skill', undefined, { wf: `step:skill:${name}` });
    pick.append(el('b', '', name), ...(description === null || description === '' ? [] : [el('span', '', description)]));
    pick.addEventListener('click', () => void wsAdd(name));
    fmSwitch(pick);
    const item = el('li');
    item.append(pick);
    list.append(item);
  }
  return [list];
}

// "New step" in the panel, while it is open; where the workflow drawn has no such place any more, or the
// steps do not show, it closes. A draft whose check is still to come decides nothing yet. The panel for
// what else shows there: null once "New step" is drawn in it.
function wsPanel(shown: WfShown | null, panel: HTMLElement | null): HTMLElement | null {
  const { place } = ws;
  if (place === null) {
    return panel;
  }
  if (panel === null || shown === null || wf.view !== 'steps' || (fmHeld()?.check !== null && !wsStands(shown).includes(place))) {
    wsClose();
    return panel;
  }
  const head = el('div', 'wf-ihead');
  const cancel = button('btn small', 'Cancel', { wf: 'step:cancel' });
  cancel.addEventListener('click', closeWorkflowInspector);
  head.append(el('h3', '', 'New step'), cancel);
  const label = el('label', 'fm-other');
  const search = el('input');
  search.type = 'text';
  search.value = ws.query;
  search.dataset.wf = 'step:search';
  search.setAttribute('autocomplete', 'off');
  search.setAttribute('spellcheck', 'false');
  if (ws.skills !== null && ws.skills.length > 0) {
    search.setAttribute('placeholder', `Search the ${ws.skills.length} installed skill${ws.skills.length === 1 ? '' : 's'}…`);
  }
  label.append(el('span', '', 'Skill'), search);
  const list = el('div', 'ws-list');
  list.append(...wsList());
  search.addEventListener('input', () => {
    ws.query = search.value;
    list.replaceChildren(...wsList());
  });
  const box = el('div', 'fm ws-new');
  box.append(label, wsNote(WS_NEW, fm.busy !== null && fm.busy.used.startsWith('step:skill:')), list);
  panel.setAttribute('aria-label', 'New step');
  panel.replaceChildren(head, el('p', '', `Claude reads the change by the skill you choose: once, right after ${wpNodeName(shown, place)}${place === 'implement' ? ' and before the reviews' : ''}. It changes nothing itself.`), box);
  return null;
}

// The line for what became of an addition or a removal, by where its note belongs: that it is being
// checked, or why it was not taken.
function wsNote(at: string, busy: boolean): HTMLElement {
  const note = el('p', `fm-note ${busy ? 'muted' : 'err-text'}`, busy ? 'Checking your choice…' : fm.note?.at === at ? fm.note.text : '');
  note.setAttribute('role', 'status');
  return note;
}

// ---------- Added, removed, brought back ----------

// The draft changed by a step, on the way of a choice (fmChoose). ask: what the check is asked with the
// draft's text, or why nothing is asked. What the change left, applied already (before: the text it was
// made in; again: the page is to be read again, fmFinish's), or why it was not taken; undefined: it could
// not begin, or was dropped meanwhile. used: the control, by its data-wf.
async function wsChange(used: string, ask: (text: string) => ({ content: string } & FmEdit) | string): Promise<{ before: string; after: string; again: boolean } | string | undefined> {
  const { workspace } = wf;
  const shown = wfShown();
  if (workspace === null || shown === null || !fmEditable(shown) || fmOff()) {
    return undefined;
  }
  fmDrop();
  edArm(false);
  const { run } = fm;
  fm.busy = { at: used, used };
  // Not every browser focuses a button that is clicked.
  wsControl(used)?.focus({ preventScroll: true });
  fmDraw();
  const base = fmPassed() ?? await fmBase(workspace, run);
  // Why the file could not be read is nothing to say either, once this was dropped.
  if (run !== fm.run || base === undefined) {
    return undefined;
  }
  if (typeof base === 'string') {
    return base;
  }
  const { draft, fresh } = base;
  const before = draft.text;
  const asked = ask(before);
  const answer = typeof asked === 'string' ? asked : await fmAsk(workspace, asked);
  if (run !== fm.run) {
    return undefined;
  }
  return typeof answer === 'string' ? answer : { before, after: answer.content, again: fmApply(workspace, { draft, fresh, back: false, answer }) };
}

// The skill chosen: a step with its name as ID, right after the step whose place it is. Where a step, a
// message or a stage after the job has that ID, it gets a number. Then the step is open, with the focus on what becomes of what it finds; but
// where the person went on to something else meanwhile, that stays.
async function wsAdd(skill: string): Promise<void> {
  const { place } = ws;
  const shown = wfShown();
  if (place === null || shown === null) {
    return;
  }
  const taken = new Set([...[...shown.nodes, ...wpSteps(shown)].map((node) => node.id), ...wlIds(shown)]);
  let id = skill;
  for (let number = 2; taken.has(id); number += 1) {
    id = `${skill}-${number}`;
  }
  const used = `step:skill:${skill}`;
  const changed = await wsChange(used, (content) => ({ content, add: { after: place, id, skill } }));
  if (changed === undefined) {
    return;
  }
  const open = ws.place !== null;
  if (typeof changed === 'string') {
    fm.note = { at: WS_NEW, name: 'New step', text: `Not added. ${changed}` };
  } else if (open || edOpen()) {
    wsClose();
    wf.step = id;
    wf.inspector = true;
    yamlSettled();
  }
  if (await fmFinish(typeof changed !== 'string' && changed.again, used) !== false || !open) {
    return;
  }
  const row = fmRow(`steps.${id}.findings`);
  if (typeof changed === 'string' || row === undefined) {
    wsControl(typeof changed === 'string' ? used : 'back')?.focus({ preventScroll: true });
    return;
  }
  row.scrollIntoView({ block: 'nearest' });
  fmFocus(row);
}

// The end of a step's details: "Remove this step" where the file that the page changes adds it, or, for
// one that the settings of all workspaces add, where that is done. Nothing for any other step, nor where
// the answer does not say which file adds it.
function wsRemoval(shown: WfShown, step: WorkflowViewStep): HTMLElement[] {
  if (step.origin !== 'inserted' || step.added_in == null) {
    return [];
  }
  if (step.added_in !== ED_TARGET.source) {
    return step.added_in === 'shared' ? [el('p', 'muted fs12', `This step comes from ${ED_TARGET.file(WP_ALL)}, so it is removed there.`)] : [];
  }
  if (!fmEditable(shown)) {
    return [];
  }
  const { name } = wpStepWords(step);
  const remove = button('btn small', 'Remove this step', { wf: wsRemoveAt(step.id) });
  remove.addEventListener('click', () => void wsRemove(step.id, name));
  fmSwitch(remove);
  const box = el('div', 'ws-remove');
  box.append(remove, wsNote(wsRemoveAt(step.id), fm.busy?.used === wsRemoveAt(step.id)));
  return [box];
}

// A step taken out of the file's text: the panel closes, or beside the text goes on with the line of the
// cursor, and the focus goes to the bar, which has the way back (wsGoneNodes).
async function wsRemove(id: string, name: string): Promise<void> {
  const used = wsRemoveAt(id);
  const { workspace } = wf;
  const changed = await wsChange(used, (content) => ({ content, remove: id }));
  if (changed === undefined || workspace === null) {
    return;
  }
  if (typeof changed === 'string') {
    fm.note = { at: used, name, text: `Not removed. ${changed}` };
  } else {
    ed.gone = { workspace, id, name, before: changed.before, after: changed.after, refused: null };
    if (wf.step === id) {
      wf.step = null;
      wf.inspector = false;
    }
    wy.kept = false;
    yamlSettled();
  }
  if (await fmFinish(typeof changed !== 'string' && changed.again, used) === false) {
    (typeof changed === 'string' ? wsControl(used) : byId('workflow').querySelector<HTMLElement>('.fm-bar'))?.focus({ preventScroll: true });
  }
}

// The bar's words of the step removed last, with the way back, off while no value can be changed.
function wsGoneNodes(): HTMLElement[] {
  const { gone } = ed;
  if (gone === null || gone.workspace !== wf.workspace) {
    return [];
  }
  const shown = wfShown();
  const line = el('p', 'fm-status muted', `${gone.name} is removed.`);
  line.setAttribute('role', 'status');
  const back = button('btn', 'Bring it back', { wf: 'step:back' });
  back.addEventListener('click', () => void wsBringBack());
  fmSwitch(back);
  back.disabled ||= shown === null || !fmEditable(shown);
  const row = el('div', 'acts');
  row.append(back);
  const refused = el('p', 'fm-status err-text', gone.refused ?? '');
  refused.setAttribute('role', 'status');
  return [line, ...(gone.refused === null ? [] : [refused]), row];
}

// How many lines two texts have in common from their start on.
function wsAlike(one: readonly string[], other: readonly string[]): number {
  const end = one.findIndex((line, index) => line !== other[index]);
  return end < 0 ? one.length : end;
}

// The text with the lines that the removal took back in their place, and with what was written since: the
// place is known by the lines above it, where the text still begins with them, else by those below it,
// where it still ends with them. Where the step's lines were the first or the last of the file, one side
// has none: the file's first line, or its last, says that the place is still there. null where neither
// side tells it. A last line without a line end is the same line as one with it; the text ends as it did.
function wsRestored(text: string, gone: EdGone): string | null {
  const lineEnd = /\r?\n/.exec(gone.before)?.[0] ?? '\n';
  if (!text.endsWith('\n')) {
    return wsRestored(`${text}${lineEnd}`, gone)?.slice(0, -lineEnd.length) ?? null;
  }
  const [before, after, now] = [gone.before, gone.after, text].map((of) => (of.endsWith('\n') ? of : `${of}${lineEnd}`).split(/(?<=\n)/)) as [string[], string[], string[]];
  const above = wsAlike(after, before);
  const below = Math.min(wsAlike(after.toReversed(), before.toReversed()), after.length - above, before.length - above);
  const upTo = after.length - below;
  const start = wsAlike(after, now);
  if (start > 0 && upTo <= start) {
    return [...before.slice(0, before.length - below), ...now.slice(upTo)].join('');
  }
  const [end, rest] = [wsAlike(after.toReversed(), now.toReversed()), after.length - above];
  return end > 0 && rest <= end ? [...now.slice(0, now.length - rest), ...before.slice(above)].join('') : null;
}

// The step put back, as a change of the file as it is now: nothing written since is undone with it.
async function wsBringBack(): Promise<void> {
  const { gone } = ed;
  if (gone === null || gone.workspace !== wf.workspace) {
    return;
  }
  gone.refused = null;
  const used = 'step:back';
  const changed = await wsChange(used, (text) => {
    const content = wsRestored(text, gone);
    return content === null ? 'The file has another text since the step was removed.' : { content };
  });
  if (changed === undefined) {
    return;
  }
  if (typeof changed === 'string') {
    gone.refused = `Not brought back. ${changed}`;
  } else {
    yamlSettled();
  }
  if (await fmFinish(typeof changed !== 'string' && changed.again, used) !== false) {
    return;
  }
  // The bar goes where the text is the saved one again.
  const bar = byId('workflow').querySelector<HTMLElement>('.fm-bar');
  if (bar === null && edOpen()) {
    yamlFocus();
  } else {
    (bar ?? wfStepButton(gone.id) ?? byId('workflow').querySelector<HTMLElement>('[data-back]'))?.focus({ preventScroll: true });
  }
}
