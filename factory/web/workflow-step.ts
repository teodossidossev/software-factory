// workflow-step.js, add, remove and restore workflow steps in the draft.
// Offer removal only when editing the settings file that adds the step.
'use strict';

// Closing New step advances the read number so a late skills response is ignored.
const ws: { place: WorkflowViewPlace | null; query: string; skills: SkillRow[] | null; error: string | null; read: number } = { place: null, query: '', skills: null, error: null, read: 0 };

// Match the workflow schema’s ID_PATTERN so skill names can serve as step IDs.
const WS_ID = /^[a-z][a-z0-9_-]*$/;
const WS_NEW = 'step:new';
const wsRemoveAt = (id: string): string => `step:remove:${id}`;

const wsControl = (name: string): HTMLElement | undefined => [...byId('workflow').querySelectorAll<HTMLElement>('button[data-wf], input[data-wf]')].find((node) => node.dataset.wf === name);

const wsAddAt = ({ side, anchor }: WorkflowViewPlace): string => `step:add${side === 'before' ? '-before' : ''}:${anchor}`;

// The places that the server gives for the workflow on the page, also for a draft.
const wsStands = (shown: WfShown): WorkflowViewPlace[] => (!fmEditable(shown) ? []
  : (shown.own_step_places ?? []).filter(({ row }) => shown.nodes.some((node) => node.type === 'step' && node.id === row)));

function wsRow(place: WorkflowViewPlace, name: string, pieces: readonly HTMLElement[]): HTMLElement {
  const item = el('li', 'wp-stage ws-add');
  const add = button('btn small', 'Add a step', { wf: wsAddAt(place) });
  add.setAttribute('aria-label', `Add a step ${place.side} ${name}`);
  add.addEventListener('click', () => wsOpen(place));
  item.append(...pieces, add);
  return item;
}

function wsOpen(place: WorkflowViewPlace): void {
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

function wsCancel(): boolean {
  const { place } = ws;
  if (place === null) {
    return false;
  }
  // Cancel the pending addition too, so its validation response cannot change the draft.
  fmStop();
  wsClose();
  fmDraw();
  void edFollow();
  (wsControl(wsAddAt(place)) ?? wfHeading())?.focus();
  return true;
}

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

// What the step does at this place. A row that is there already comes before a step after Implement.
function wsWords(shown: WfShown, { side, anchor, row }: WorkflowViewPlace): string {
  const [reads, when] = side === 'before' ? ['the Task and the code', 'before the Implementer begins']
    : ['the change', row !== anchor ? 'after the other steps there and before the reviews' : `right after ${wpNodeName(shown, anchor)}${anchor === 'implement' ? ' and before the reviews' : ''}`];
  return `Claude reads ${reads} by the skill you choose: once, ${when}. It changes nothing itself.`;
}

// Wait for draft validation before deciding the insertion point disappeared.
// Return null when New step has taken over the inspector.
function wsPanel(shown: WfShown | null, panel: HTMLElement | null): HTMLElement | null {
  if (ws.place === null) {
    return panel;
  }
  // Another step can have joined the row of the place that was opened.
  const place = shown === null ? undefined : wsStands(shown).find((stand) => wsAddAt(stand) === wsAddAt(ws.place!)) ?? (fmHeld()?.check === null ? ws.place : undefined);
  if (panel === null || shown === null || wf.view !== 'steps' || place === undefined) {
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
  panel.replaceChildren(head, el('p', '', wsWords(shown, place)), box);
  return null;
}

function wsNote(at: string, busy: boolean): HTMLElement {
  const note = el('p', `fm-note ${busy ? 'muted' : 'err-text'}`, busy ? 'Checking your choice…' : fm.note?.at === at ? fm.note.text : '');
  note.setAttribute('role', 'status');
  return note;
}

// The callback can refuse the edit with a message before validation.
// Undefined means the edit was blocked or superseded. A string explains a failure.
// Success applies the edit to the draft. If again is true, refresh the page.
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
  // Some browsers leave focus unchanged when a button is clicked.
  wsControl(used)?.focus({ preventScroll: true });
  fmDraw();
  const base = fmPassed() ?? await fmBase(workspace, run);
  // Discard read errors from superseded edits too.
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
  const { side, anchor } = place;
  const changed = await wsChange(used, (content) => ({ content, add: { ...(side === 'before' ? { before: anchor } : { after: anchor }), id, skill } }));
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
    (typeof changed === 'string' ? wsControl(used) : wfHeading())?.focus({ preventScroll: true });
    return;
  }
  row.scrollIntoView({ block: 'nearest' });
  fmFocus(row);
}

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

function wsAlike(one: readonly string[], other: readonly string[]): number {
  const end = one.findIndex((line, index) => line !== other[index]);
  return end < 0 ? one.length : end;
}

// Match lines from the start or end of the draft up to the removal site to keep later edits.
// Return null if neither match locates the removed step. Keep the final newline as it was.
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
  const bar = byId('workflow').querySelector<HTMLElement>('.fm-bar');
  if (bar === null && edOpen()) {
    yamlFocus();
  } else {
    (bar ?? wfStepButton(gone.id) ?? wfHeading())?.focus({ preventScroll: true });
  }
}
