// workflow-view.js, the dashboard's script right after workflow-settings.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-view.ts into dist/web/: the Workflow page (#workflow),
// beside Goals. "How a ticket reaches main": a registered workspace's effective workflow (its
// template with the shared settings and the workspace's overlay, api/workflows) on one rail from the
// request to the hand-over, drawn by workflow-planning.js: the planning, the Start rule and the job; or,
// as the first entry of the workspaces' list, what all of them share (WP_ALL: the template with the
// shared settings alone, whose file then takes the overlay's place below). Above it "Who does what",
// whose chips highlight an actor's rows, and Show step IDs; at the top right the
// workspace and the page's two views, Steps and YAML, which has the file as text in the place of the
// rail (workflow-yaml.js). Beside the rail a sticky panel: "Where you act", links to the
// user's own steps, until a step is selected, then that step's details in order: what it does with
// its actor, when it runs, its settings with their current values and sources, a planning stage's
// routes in words or a job step's "By itself", "When it stops for you" and "Your answers"
// (workflow-stops.js), what the workspace overlay may change on it, whether it is the template's or
// an inserted step, and its ID only with Show step IDs. Close (and Escape, routing.js) goes back to "Where you act" and
// puts the focus on the step's name, Escape in the panel on the value of the rail that led there. The
// arrows, Home and End move the focus and the selection between the steps' names.
//
// The workspace shown is the one chosen on this page, kept in localStorage (WF_WORKSPACE_KEY);
// without a choice the read names none and the server shows its default (software-factory when
// registered, else the first). A kept choice the server no longer knows (an empty 404) is forgotten
// and the default read at once, without an error. Each open, change of workspace and Retry reads
// again, clearing the rail and the panel until the answer, and an answer to an older read or to a
// page left is dropped. Where the answer says can_edit_overlay, the values can be changed in the
// details' controls (workflow-form.js) and in the text; both change one unsaved draft
// (workflow-editor.js), which either view shows, with a bar under it. A click on a value of the rail
// leads to its row in the details.
//
// The address names the entry shown and the view, #workflow?ws=<workspace>&view=yaml (workflowQuery in
// workflow-yaml.js), and each choice of either is a history entry; an address is not remembered as a choice.
// #workflow/<step> (routing.js) opens the page with that step's details, and
// #workflow/_shared[:<step>] on the shared settings; both then take the other form. Every string
// of the answer is set as text. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

const WF_WORKSPACE_KEY = 'sf-workflow-workspace';

// The page's state: the workspace shown (null until an answer names one), the one chosen (asked for
// by name; null: the server's default; undefined until read from the store), the one an address named,
// shown in its place until another is chosen or the page is opened again (null: none), the workspace
// shown last while all are (null: none yet), the registered workspaces as last read, the selection read (null while a read runs), a read's error, the read
// under way, the step selected (its key: a job step's ID, "plan:<id>" for a planning stage),
// whether its details are open, the view, Codex's own model and effort of the last answer
// (nulls without them), what its form offers (null without one) and its engine (null without a
// workspace and from an older server), with which a draft is drawn too where that answer was about
// the draft's workspace (known: the one it was about, null before the first), and the step whose
// details are to open (its key: an address's, or the open one when the page is read with an unsaved
// draft) until the projection that decides came (wfArrive), whether a Save of another entry changed a
// file that the one shown goes by since its read began (due: to be read again; reading: that is under
// way; null: no), the number of the last read made for that (edFollow), and the control that lost the
// focus because it is off for now (wfRefocus).
const wf: {
  workspace: string | null;
  chosen: string | null | undefined;
  visiting: string | null;
  before: string | null;
  workspaces: string[];
  selection: WorkflowViewSelection | null;
  loading: boolean;
  error: string | null;
  load: number;
  step: string | null;
  inspector: boolean;
  view: 'steps' | 'yaml';
  canEdit: boolean;
  codex: WpCodexDefaults;
  form: NonNullable<WorkflowViewPayload['form']> | null;
  engine: NonNullable<WorkflowViewPayload['engine']> | null;
  known: string | null;
  wanted: string | null;
  stale: 'due' | 'reading' | null;
  follow: number;
  off: WfFocus | null;
} = {
  workspace: null, chosen: undefined, visiting: null, before: null, workspaces: [], selection: null, loading: false, error: null, load: 0, step: null, inspector: false, view: 'steps', canEdit: false, codex: WP_NO_CODEX,
  form: null, engine: null, known: null, wanted: null, stale: null, follow: 0, off: null,
};

type WfShown = Extract<WorkflowViewSelection, { state: 'ok' }>;

// The entry the page asks for: an address's, else the one chosen (null: the server's default).
const wfAsked = (): string | null => wf.visiting ?? wf.chosen ?? null;

// The page opened, with a step of an address (its key) that step's details once it is read; visiting
// and view: the entry and the view an address names, whose history entry this is then (address). Where
// the entry shown changes, nothing of the one before stays.
function openWorkflow(step: string | null = null, visiting: string | null = null, view: typeof wf.view = 'steps', address = false): void {
  if (ui.job !== null) {
    leaveJob();
  }
  if (state.drawer !== null) {
    hideDrawer();
  }
  ui.screen = 'workflow';
  ui.job = null;
  ui.ticket = null;
  ui.pending = false;
  byId('board').hidden = true;
  byId('job').hidden = true;
  byId('ticket').hidden = true;
  leavePages();
  byId('workflow').hidden = false;
  wf.chosen ??= store.get(WF_WORKSPACE_KEY);
  const before = wfAsked();
  wf.visiting = visiting;
  wf.view = view;
  setHash(address);
  if (wfAsked() !== before) {
    wf.workspace = wfAsked();
    wf.step = null;
    wf.inspector = false;
  }
  ed.workspace = wf.workspace;
  yamlOpening();
  wf.wanted = step;
  void loadWorkflowView();
  byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus();
}

// #workflow/<step>, a job step's ID (ID_PATTERN in src/workflow-schema.ts) or plan:<id>: the page
// with that step's details; #workflow/_shared:<step> with them in what all workspaces share, and
// #workflow/_shared with nothing selected there. The history entry takes the page's other address
// (workflowQuery). Whether the hash is such an address.
function routeWorkflowStep(hash: string): boolean {
  const found = /^workflow\/(?:(_shared)(?::|$))?((?:plan:)?[a-z][a-z0-9_-]*)?$/.exec(hash);
  if (found === null || (found[2] === undefined && hash !== `workflow/${WP_ALL}`)) {
    return false;
  }
  openWorkflow(found[2] ?? null, found[1] ?? null, 'steps', true);
  return true;
}

// Another entry of the list chosen, in the list or by the details' pair, and remembered; step: the key
// of the step to open there.
function wfChoose(workspace: string, step: string | null = null): void {
  wfLeaveEntry();
  wf.chosen = workspace;
  wf.visiting = null;
  store.set(WF_WORKSPACE_KEY, workspace);
  setHash();
  wfTurn(workspace, step);
}

// The page turned to another entry (null: the server's default), in the view that shows. A choice of
// the form under way is dropped; the draft of the entry left stays in memory.
function wfTurn(workspace: string | null, step: string | null = null): void {
  wf.workspace = workspace;
  wf.step = null;
  wf.inspector = false;
  wf.wanted = step;
  edLeave(workspace);
  yamlOpening();
  void loadWorkflowView();
}

// The page left: an answer still under way is dropped.
function leaveWorkflow(): void {
  wf.load += 1;
  wf.loading = false;
  edLeave(null);
}

const wfPath = (workspace: string | null): string => `api/workflows${workspace === null ? '' : `?workspace=${encodeURIComponent(workspace)}`}`;

// The page's answer taken over, also as what the drafts there were when its read began compare with.
function wfTake(data: WorkflowViewPayload, drafts: ReadonlySet<EdDraft>): void {
  wf.workspaces = data.workspaces;
  wf.selection = data.selection;
  wf.canEdit = data.can_edit_overlay;
  wf.codex = data.codex_defaults ?? WP_NO_CODEX;
  wf.form = data.form ?? null;
  wf.engine = data.form?.engine ?? data.engine ?? null;
  wf.workspace = data.selection?.workspace ?? null;
  wf.known = wf.workspace;
  if (!wpAll()) {
    wf.before = wf.workspace;
  }
  edPageRead(wf.selection, drafts);
}

// One read of the chosen workspace (the server's default without a choice); its answer is applied
// only when it is the last read and the page is shown. A read without an answer within ED_WAIT_MS
// failed as any other: the page says so with Retry, and nothing reads again by itself. A chosen workspace the server does not know
// is forgotten and the default read instead; an address's that it does not know, and the chosen one
// read. A choice of the form under way is dropped (fmStop); the page then takes over the workspace's
// draft, whose check decides which steps there are (edCheck), or in the YAML view without one reads the
// file (edLoad). quiet: for the choice under way itself, which goes on until the answer, and for the
// text in its field; until then the page stays as it is drawn. After it what a Save of another entry
// changed meanwhile is read (edFollow).
async function loadWorkflowView(quiet = false): Promise<void> {
  wf.load += 1;
  const load = wf.load;
  let next: ReturnType<typeof edShow> = null;
  const drafts = new Set(ed.drafts.values());
  const { wanted } = wf;
  wf.loading = true;
  wf.stale = null;
  wf.error = null;
  if (!quiet) {
    fmStop();
    wf.selection = null;
    renderWorkflow();
  }
  const asked = wfAsked();
  try {
    const data = payload<WorkflowViewPayload>(await edAnswer(getText(wfPath(asked))));
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    wfTake(data, drafts);
    next = edShow(wf.workspace);
    // The step that is open waits for the text's check, too.
    const checking = next === 'check' || (next === 'read' && edDraft() === undefined);
    if (checking && wf.inspector) {
      wf.wanted ??= wf.step;
    }
    wfArrive(checking);
    const shown = wfShown();
    if (shown === null || wf.step === null || wfFind(shown, wf.step) === undefined) {
      wf.step = null;
      wf.inspector = false;
    }
  } catch (error) {
    if (load !== wf.load || ui.screen !== 'workflow') {
      return;
    }
    const message = errorMessage(error);
    if (message.endsWith(': HTTP 404') && asked !== null) {
      if (wf.visiting === null) {
        store.remove(WF_WORKSPACE_KEY);
        wf.chosen = null;
      }
      wf.visiting = null;
      wf.workspace = null;
      wf.step = null;
      wf.inspector = false;
      setHash(true);
      void loadWorkflowView();
      return;
    }
    wf.selection = null;
    wf.error = message;
    // A Save that waited is dropped: the text was checked beside files that may have changed.
    ed.queued = null;
  }
  wf.loading = false;
  if (quiet) {
    fmStop();
    // Scrolled as it was.
    fmDraw();
  } else {
    renderWorkflow();
  }
  if (wanted !== null) {
    wfStepButton(wanted)?.scrollIntoView({ block: 'nearest' });
  }
  if (next === 'read') {
    void edLoad(quiet && edDraft() !== undefined);
  } else if (next === 'check') {
    void edCheck();
  }
  fmReturn();
  edFlush();
  void edFollow();
}

// The step that is wanted selected with its details open, or nothing selected where the workflow
// drawn lacks it. pending: a draft's check is still to say which steps there are, so the step stays
// wanted, until the person chooses another one or closes the details. The step when it was not open
// before, else null.
function wfArrive(pending = false): string | null {
  const { wanted } = wf;
  if (wanted === null) {
    return null;
  }
  const shown = wfShown();
  const found = shown !== null && wfFind(shown, wanted) !== undefined;
  const opened = found && !(wf.inspector && wf.step === wanted);
  wf.step = found ? wanted : null;
  wf.inspector = found;
  wf.wanted = pending ? wanted : null;
  return opened ? wanted : null;
}

// The workflow drawn: none before the page's read, then the draft's while it passes its checks (in the
// YAML view also what the last one that did gave, until the text passes again), else the selection
// read when it is valid.
function wfShown(): WfShown | null {
  if (wf.selection === null) {
    return null;
  }
  const draft = fmHeld();
  return draft?.check?.valid === true ? draft.check.projection : (edOpen() ? draft?.seen : null) ?? (wf.selection.state === 'ok' ? wf.selection : null);
}

// What a key selects: a planning stage, or a job step with the groups around it (outermost first).
type WfFound = { kind: 'stage'; stage: WorkflowViewPlanningStage } | { kind: 'step'; step: WorkflowViewStep; groups: WorkflowViewGroup[] };

function wfFind(shown: WfShown, key: string): WfFound | undefined {
  if (key.startsWith('plan:')) {
    const stage = shown.planning?.stages.find((item) => `plan:${item.id}` === key && !WP_FOLDED.has(item.id));
    return stage === undefined ? undefined : { kind: 'stage', stage };
  }
  const tree = wpTree(shown.nodes);
  const walk = (node: WpTree, around: WorkflowViewGroup[]): WfFound | undefined => {
    if (node.node.type === 'step') {
      return node.node.id === key ? { kind: 'step', step: node.node, groups: around } : undefined;
    }
    const group = node.node;
    for (const child of node.children) {
      const found = walk(child, [...around, group]);
      if (found !== undefined) {
        return found;
      }
    }
    return undefined;
  };
  return tree === null ? undefined : walk(tree, []);
}

// A step chosen on the rail or in "Where you act": selected, its details opened.
function selectWorkflowStep(key: string, focus = false): void {
  const shown = wfShown();
  if (shown === null || wfFind(shown, key) === undefined) {
    return;
  }
  if (key !== wf.step) {
    fm.note = null;
  }
  wsClose();
  fm.from = null;
  wf.wanted = null;
  wf.step = key;
  wf.inspector = true;
  wfSync(true);
  if (focus) {
    wfStepButton(key)?.focus();
  }
}

const wfStepButton = (key: string): HTMLElement | undefined =>
  [...byId('workflow').querySelectorAll<HTMLElement>('button[data-wfstep]')].find((node) => node.dataset.wfstep === key);

function workflowInspectorShown(): boolean {
  return ui.screen === 'workflow' && wf.view === 'steps' && ((wf.inspector && wf.step !== null) || ws.place !== null) && wfShown() !== null;
}

// Escape in the panel, in its fields too: in the steps it closes the details, with the focus on the
// value of the rail that led there, else on the step's name; beside the text it goes back to the text.
// Whether it did either.
function workflowEscape(target: HTMLElement | null): boolean {
  if (ui.screen !== 'workflow' || target === null || target.closest('.wf-inspector') === null) {
    return false;
  }
  if (edOpen() && yamlMounted()) {
    yamlFocus();
    return true;
  }
  if (!workflowInspectorShown()) {
    return false;
  }
  const from = fm.from?.key === wf.step ? `rail:${fm.from.at}` : null;
  closeWorkflowInspector();
  [...byId('workflow').querySelectorAll<HTMLElement>('.wp-value')].find((node) => node.dataset.wf === from)?.focus();
  return true;
}

// Ctrl+S: Save, as the bar's button does it, and nothing where that is off or there is no bar.
function workflowSave(): void {
  const bar = byId('workflow').querySelector<HTMLElement>('.fm-bar');
  if (bar === null) {
    return;
  }
  if (bar.contains(document.activeElement)) {
    fmSave();
  } else {
    void edSave();
  }
}

// The details closed: the panel shows "Where you act", the step stays selected and its name has
// the focus. "New step" in their place goes back to its button.
function closeWorkflowInspector(): void {
  if (wsCancel()) {
    return;
  }
  wf.wanted = null;
  wf.inspector = false;
  wfSync();
  if (wf.step !== null) {
    wfStepButton(wf.step)?.focus();
  }
}

const wfLower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

// A list of lines, one item each.
function wfLines(className: string, lines: readonly string[]): HTMLElement {
  const list = el('ul', className);
  list.append(...lines.map((line) => el('li', '', line)));
  return list;
}

// A job step's routes and stops (workflow-stops.js), each part only when it has something: what
// happens by itself, when it stops for the user and the user's answers there, for the step and the
// groups around it.
function wfStepStops(shown: WfShown, step: WorkflowViewStep, groups: readonly WorkflowViewGroup[]): HTMLElement[] {
  const nodes = new Set([step.id, ...groups.map((group) => group.id)]);
  const itself = wpByItself(shown, nodes);
  const reasons = wpStopReasons(shown, nodes);
  const answers = wpYourAnswers(shown, nodes);
  return [
    ...(itself.length === 0 ? [] : [wfPart('By itself', wfLines('wf-routes', itself))]),
    ...(reasons.length === 0 ? [] : [wfPart('When it stops for you', wfLines('wf-reasons', reasons))]),
    ...(answers.length === 0 ? [] : [wfPart('Your answers', wfList(answers, 'wf-dl wf-answers'))]),
  ];
}

// A planning stage's routes in words: its loop and the loops back to it.
function wfStageRoutes(shown: WfShown, stage: WorkflowViewPlanningStage): string[] {
  const stages = shown.planning?.stages ?? [];
  const label = (id: string): string => stages.find((item) => item.id === id)?.label ?? wpHuman(id);
  return stages.filter((item) => item.loop !== null && (item.id === stage.id || item.loop.to === stage.id)).map((item) => {
    const loop = item.loop!;
    return `${item.label}: back to ${label(loop.to)}, ${wpNoRounds(loop) ?? `up to ${loop.rounds} round${loop.rounds === 1 ? '' : 's'}`}.`;
  });
}

// A titled part of the details.
function wfPart(title: string, ...content: HTMLElement[]): HTMLElement {
  const part = el('section', 'wf-part');
  part.append(el('h4', '', title), ...content);
  return part;
}

function wfList(rows: ReadonlyArray<[string, string]>, className = 'wf-dl'): HTMLElement {
  const list = el('dl', className);
  for (const [name, value] of rows) {
    list.append(el('dt', '', name), el('dd', '', value));
  }
  return list;
}

// The details' heading: the name of the step or the stage.
function wfHead(found: WfFound): HTMLElement {
  const head = el('div', 'wf-ihead');
  head.append(el('h3', '', found.kind === 'stage' ? found.stage.label : wpStepWords(found.step).name));
  return head;
}

// The details of what is selected, in order: what it does with its actor, when it runs, its
// settings, a planning stage's routes or a job step's routes and stops (wfStepStops), what the
// overlay may change, its origin, with Show step IDs its ID, and an added step's way out (wsRemoval).
function wfDetails(shown: WfShown, found: WfFound): HTMLElement[] {
  const stage = found.kind === 'stage' ? found.stage : null;
  const step = found.kind === 'step' ? found.step : null;
  const groups = found.kind === 'step' ? found.groups : [];
  const inParallel = groups.some((group) => group.kind === 'parallel');
  const words = step === null ? { name: stage!.label, when: stage!.when, does: stage!.does } : wpStepWords(step, inParallel ? '' : 'In sequence', shown);
  const actors = step === null ? wpStageActors(stage!) : [wpStepActor(step)];
  const purpose = el('p', 'wf-purpose');
  for (const actor of actors) {
    purpose.append(el('span', `wp-tag wp-a-${actor.token}`, actor.name), document.createTextNode(' '));
  }
  purpose.append(document.createTextNode(words.does));
  // Without a timing of its own, a step in a parallel group runs at once with its siblings, or, in a
  // sequential branch of one, after the step before it in that branch.
  const branch = inParallel && groups.at(-1)?.kind === 'sequential';
  const when = words.when !== '' ? words.when : branch ? 'in order within its branch, beside the group\'s other branches' : inParallel ? 'at once with the other steps of its group' : 'in sequence';
  const parts: HTMLElement[] = [purpose, el('p', 'wf-when', `Runs ${wfLower(when)}.`)];
  const settings = step === null ? wfStageSettings(shown, stage!) : wfStepSettings(shown, step);
  parts.push(wfPart(
    'Settings', ...fmLocked(shown, settings), ...wpPair(shown, found, settings), ...fmNoteApart(shown, wf.step), ...(step === null ? [] : wpEngineNote()),
    settings.length === 0 ? el('p', 'muted fs12', 'It has no settings of its own.') : fmRows(shown, found, settings),
  ));
  const routes = step === null ? wfStageRoutes(shown, stage!) : [];
  if (routes.length > 0) {
    parts.push(wfPart('Routes', wfLines('wf-routes', routes)));
  }
  if (step !== null) {
    parts.push(...wfStepStops(shown, step, groups));
  }
  const paths = step === null ? stage!.overlay_paths : step.overlay_paths;
  const overlay = paths.length === 0 ? [el('p', 'muted fs12', 'Nothing: the planning is the template\'s.')] : [el('p', 'fs12', `${wpAll() ? 'The shared settings' : 'A workspace overlay'} may change "a step's fields, an optional step on or off, a step added after a named one."`), (() => {
    const list = el('ul', 'wf-paths');
    list.append(...paths.map((path) => {
      const item = el('li');
      item.append(el('code', '', path));
      if (path === 'insert_after[].step' && step !== null) {
        // The ID itself only behind Show step IDs.
        item.append(document.createTextNode(` (the entry whose step.id is ${wp.ids ? step.id : 'this step\'s ID'})`));
      }
      return item;
    }));
    return list;
  })()];
  parts.push(wfPart(`What the ${wpAll() ? 'shared settings' : 'workspace overlay'} may change`, ...overlay));
  parts.push(el('p', 'wf-origin', step !== null && step.origin === 'inserted' ? 'Inserted step' : 'Template step'));
  if (wp.ids) {
    const id = el('p', 'wf-stepid muted fs12', 'Step ID ');
    id.append(el('code', '', step === null ? stage!.id : step.id));
    parts.push(id);
  }
  return step === null ? parts : [...parts, ...wsRemoval(shown, step)];
}

// "Where you act": a link to each of the user's own steps, with when it runs.
function wfWhereYouAct(shown: WfShown): HTMLElement[] {
  const links: Array<{ key: string; name: string; when: string }> = [];
  for (const row of wpPlanningRows(shown)) {
    const stage = shown.planning!.stages.find((item) => item.id === row.id)!;
    if (row.key !== null && (stage.user || row.subs.some((sub) => 'stage' in sub && sub.stage.user))) {
      links.push({ key: row.key, name: row.name, when: row.when });
    }
  }
  for (const row of wpJobRows(shown).rows) {
    const subs = row.subs.flatMap((sub) => ('step' in sub ? [[sub.key, wpStepActor(sub.step), wpStepWords(sub.step).name, wpStepWords(sub.step).when] as const] : []));
    for (const [key, actor, name, when] of row.key !== null ? [[row.key, row.actors[0], row.name, row.when] as const, ...subs] : row.cards.map((card) => [card.key, card.actor, card.name, card.when] as const)) {
      if (actor?.token === 'you') {
        links.push({ key, name, when });
      }
    }
  }
  const lede = el('p', 'fs13', links.length === 0 ? 'Everything runs by itself. Select a step to see what drives it.' : 'Everything else runs by itself. Select a step to see what drives it.');
  const list = el('ul', 'wf-acts');
  for (const link of links) {
    const item = el('li');
    const pick = button('wf-act', link.name, { wfact: link.key });
    pick.addEventListener('click', () => selectWorkflowStep(link.key, true));
    item.append(pick);
    if (link.when !== '') {
      item.append(el('span', 'muted', ` ${link.when}`));
    }
    list.append(item);
  }
  return [el('h3', '', 'Where you act'), lede, list];
}

// The selection drawn where it shows: the names' pressed state, the actor's highlight, the IDs, the
// panel (beside the text yamlPanel's, "New step" wsPanel's) and the marked lines of the workflow in force, with scroll their
// first one scrolled into view where it is the page's text.
function wfSync(scroll = false): void {
  const page = byId('workflow');
  const shown = wfShown();
  for (const node of page.querySelectorAll<HTMLElement>('button[data-wfstep]')) {
    node.setAttribute('aria-pressed', String(node.dataset.wfstep === wf.step));
  }
  for (const node of page.querySelectorAll<HTMLElement>('[data-actors]')) {
    node.classList.toggle('wp-dim', wp.actor !== null && !(node.dataset.actors ?? '').split(' ').includes(wp.actor));
  }
  for (const node of page.querySelectorAll<HTMLElement>('button[data-wfactor]')) {
    node.setAttribute('aria-pressed', String(node.dataset.wfactor === wp.actor));
  }
  for (const node of page.querySelectorAll<HTMLElement>('.wp-id')) {
    node.hidden = !wp.ids;
  }
  const inspector = wsPanel(shown, page.querySelector<HTMLElement>('.wf-inspector'));
  const found = shown === null || wf.step === null ? undefined : wfFind(shown, wf.step);
  if (inspector !== null && edOpen()) {
    inspector.replaceChildren();
    yamlPanel(inspector, shown, found);
  } else if (inspector !== null && shown !== null) {
    inspector.replaceChildren();
    if (wf.inspector && found !== undefined) {
      const head = wfHead(found);
      if (wf.view === 'steps') {
        const close = button('btn small', 'Close', { wf: 'close' });
        close.setAttribute('aria-label', 'Close the details');
        close.addEventListener('click', closeWorkflowInspector);
        head.append(close);
      }
      inspector.setAttribute('aria-label', 'Step details');
      inspector.append(head, ...wfDetails(shown, found));
    } else {
      inspector.setAttribute('aria-label', 'Where you act');
      inspector.append(...fmNoteApart(shown, null), ...wfWhereYouAct(shown));
    }
  }
  const range = shown !== null && wf.step !== null && Object.hasOwn(shown.lines, wf.step) ? shown.lines[wf.step] : undefined;
  let first: HTMLElement | undefined;
  for (const line of page.querySelectorAll<HTMLElement>('.wf-yaml li')) {
    const number = Number(line.dataset.line);
    const marked = range !== undefined && number >= range.start && number <= range.end;
    line.classList.toggle('hl', marked);
    if (marked && first === undefined) {
      first = line;
    }
  }
  if (scroll && wf.view === 'yaml') {
    first?.scrollIntoView({ block: 'nearest' });
  }
}

// The arrows, Home and End move the focus and the selection between the steps' names.
function wfKey(event: KeyboardEvent): void {
  const buttons = [...byId('workflow').querySelectorAll<HTMLElement>('.wp-railcard button[data-wfstep]')];
  const at = buttons.findIndex((node) => node === document.activeElement);
  const to = event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : null;
  if (to === null || at < 0 || event.altKey || event.ctrlKey || event.metaKey) {
    return;
  }
  const next = buttons[Math.max(0, Math.min(buttons.length - 1, to))];
  event.preventDefault();
  if (next?.dataset.wfstep !== undefined) {
    selectWorkflowStep(next.dataset.wfstep, true);
  }
}

// "Who does what": a chip per actor, highlighting its rows; Show step IDs at the right.
function wfWho(shown: WfShown): HTMLElement {
  const bar = el('div', 'wf-who');
  bar.append(el('span', 'wf-wholabel', 'Who does what'));
  for (const actor of wpActorsOf(shown)) {
    const chip = button(`wp-chip wp-a-${actor.token}`, actor.name, { wfactor: actor.token, wf: `actor-${actor.token}` });
    chip.setAttribute('aria-pressed', String(wp.actor === actor.token));
    chip.addEventListener('click', () => {
      wp.actor = wp.actor === actor.token ? null : actor.token;
      wfSync();
    });
    bar.append(chip);
  }
  const toggle = el('label', 'wp-toggle');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = wp.ids;
  box.dataset.wf = 'ids';
  box.addEventListener('change', () => {
    wp.ids = box.checked;
    wfSync();
  });
  toggle.append(box, document.createTextNode(' Show step IDs'));
  bar.append(toggle);
  return bar;
}

// A card with its lines and Retry.
function wfRetryCard(...lines: HTMLElement[]): HTMLElement {
  const card = el('div', 'card2');
  const retry = button('btn', 'Retry', { wf: 'retry' });
  retry.addEventListener('click', () => void loadWorkflowView());
  card.append(...lines, retry);
  return card;
}

// A valid workflow's panes: "Who does what", then the rail (the Planning band and the Start rule
// when there is planning, the job) beside the sticky panel.
function wfPanes(shown: WfShown): HTMLElement[] {
  const main = el('div', 'wf-main');
  const rail = wpRail(shown, (key, at) => (at === undefined ? selectWorkflowStep(key) : fmGo(key, at)));
  rail.addEventListener('keydown', wfKey);
  const inspector = el('aside', 'wf-inspector');
  inspector.setAttribute('aria-label', 'Where you act');
  main.append(rail, inspector);
  return [wfWho(shown), main];
}

function wfBody(): HTMLElement {
  const body = el('div', 'st-body wf-body');
  const selection = wf.selection;
  const shown = wfShown();
  if (wf.loading && selection === null) {
    body.append(el('p', 'muted fs13', 'Loading the workflow…'));
  } else if (wf.error !== null) {
    body.append(wfRetryCard(el('p', 'err-text fs13', `The workflow could not be read (${wf.error}).`)));
  } else if (selection === null) {
    const card = el('div', 'card2');
    card.append(el('p', 'fs13', 'No workspace is registered: add one under Workspaces.'));
    body.append(card);
  } else if (edOpen()) {
    body.append(...yamlBody());
  } else if (shown !== null) {
    // The draft's too, over a file that is not valid.
    body.append(...(wf.view === 'yaml' ? [yamlReadOnly(shown)] : wfPanes(shown)));
  } else if (selection.state === 'invalid') {
    body.append(wfInvalidCard(selection.diagnostic));
  }
  return body;
}

// The one-line lede under the title.
function wfLede(): string {
  if (wf.view === 'yaml') {
    return yamlLede();
  }
  if (wpAll()) {
    return 'The shared settings: these values hold for every workspace that does not set its own.';
  }
  const where = wf.workspace === null ? '' : ` in ${wf.workspace}`;
  return `From your request to a merge${where}. You act at the request, the grilling and the plan approval; after Start only when the factory asks.`;
}

// The control of the page that has the focus, by what names it: data-wf, a step's name or a link of
// "Where you act", with a field's selection; where nothing has the focus the one that lost it by being
// off (wf.off); null: none of them.
type WfFocus = { by: 'wf' | 'wfstep' | 'wfact'; name: string; caret: Parameters<HTMLInputElement['setSelectionRange']> | null };
function wfFocus(): WfFocus | null {
  const active = document.activeElement;
  if (active === null || active === document.body || !document.body.contains(active)) {
    return wf.off;
  }
  if (!byId('workflow').contains(active) || !hasDataset(active)) {
    return null;
  }
  for (const by of ['wf', 'wfstep', 'wfact'] as const) {
    const name = active.dataset?.[by];
    if (name !== undefined) {
      // A checkbox has no selection (null).
      const caret = fmIsField(active) && active.selectionStart !== null ? [active.selectionStart, active.selectionEnd, active.selectionDirection ?? undefined] as WfFocus['caret'] : null;
      return { by, name, caret };
    }
  }
  return null;
}

// The focus on that control again, once the page was drawn anew; none where it is gone. One that is off
// takes none: it gets it in the drawing that turns it on, unless the person moved it meanwhile. So does
// "Add a step", whose row is not there while the controls are off.
function wfRefocus(focused: WfFocus): void {
  const { by, name, caret } = focused;
  const node = [...byId('workflow').querySelectorAll<HTMLElement>(`[data-${by}]`)].find((item) => item.dataset[by] === name);
  if (node === undefined ? name.startsWith('step:add:') : 'disabled' in node && node.disabled === true) {
    wf.off = focused;
    return;
  }
  node?.focus();
  if (caret !== null && node !== undefined && fmIsField(node)) {
    node.setSelectionRange(...caret);
  }
}

// The page drawn as it is now. The YAML view's text stays where it is while it shows, with what the
// person has in it: only what is around it is drawn anew.
function renderWorkflow(): void {
  if (ui.screen !== 'workflow') {
    return;
  }
  const page = byId('workflow');
  const backButton = button('btn back', '← Board ', { back: '', wf: 'back' });
  backButton.append(el('span', 'kbd', 'Esc'));
  backButton.setAttribute('title', 'Back to the board (Esc)');
  const t1 = el('div', 't1');
  t1.append(el('h2', 'title', 'How a ticket reaches main'));
  const pick = el('select', 'dg-pick');
  pick.setAttribute('aria-label', 'Workspace');
  pick.dataset.wf = 'workspace';
  const names = [...new Set([...(wf.workspaces.length === 0 ? [] : [WP_ALL]), ...wf.workspaces, ...(wf.workspace === null ? [] : [wf.workspace])])];
  for (const name of names) {
    const option = el('option', '', wpEntryName(name));
    option.value = name;
    pick.append(option);
  }
  pick.value = wf.workspace ?? '';
  pick.disabled = names.length === 0;
  pick.addEventListener('change', () => wfChoose(pick.value));
  const tools = el('div', 'tools');
  tools.append(pick);
  if (wf.workspace !== null) {
    const views = el('div', 'seg2');
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', 'View');
    for (const [view, text] of [['steps', 'Steps'], ['yaml', 'YAML']] as const) {
      const turn = button(wf.view === view ? 'on' : '', text, { wf: view });
      turn.setAttribute('aria-pressed', String(wf.view === view));
      turn.addEventListener('click', () => wfShow(view));
      views.append(turn);
    }
    tools.append(views);
  }
  const t2 = el('div', 't2');
  t2.append(el('span', '', wfLede()));
  const head = el('header', 'jhead');
  head.append(backButton, t1, tools, t2);
  // The focus stays on the control it was on.
  const focused = wfFocus();
  if (edOpen() && yamlMounted() && edDraft() !== undefined && wf.selection !== null) {
    page.querySelector('.jhead')?.replaceWith(head);
    page.querySelector('.fm-bar')?.remove();
    page.append(...fmBar());
  } else {
    const wrap = el('div', 'form2');
    wrap.append(wfBody());
    page.replaceChildren(head, wrap, ...fmBar());
  }
  if (edOpen()) {
    yamlFill();
  }
  wfSync();
  wf.off = null;
  if (focused !== null) {
    wfRefocus(focused);
  }
}
