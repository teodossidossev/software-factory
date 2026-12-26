// workflow-details.js, the dashboard's script right before workflow-view.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-details.ts into dist/web/: what the panel beside the rail
// of the Workflow page says. Until a step is selected "Where you act", links to the user's own steps;
// then that step's details in order: what it does with its actor, when it runs, its settings with their
// current values and sources, the steps that read a plan beside its check ("Also reads this plan") and
// at such a step its cost, a planning stage's routes in words or a job step's "By itself", "When it
// stops for you" and "Your answers" (workflow-stops.js), what the workspace overlay may change on it,
// whether it is the template's or which file adds it, with a link to its lines there (wfFileOrigin), and
// its ID only with Show step IDs. A message after the merge has details of its own (workflow-landing.js). Every string of
// the answer is set as text. A classic script, loaded in order with defer, sharing the page's globals
// with the others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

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

// The name of the step, the stage or the message.
const wfName = (found: WfFound): string => (found.kind === 'stage' ? found.stage.label : found.kind === 'message' ? wpHuman(found.message.id) : wpStepWords(found.step).name);

// The details' heading: that name, in the comparison after its workspace's.
function wfHead(found: WfFound): HTMLElement {
  const head = el('div', 'wf-ihead');
  const name = wfName(found);
  head.append(el('h3', '', wf.view === 'compare' && wf.workspace !== null ? `${cwName(wf.workspace)}: ${name}` : name));
  return head;
}

function wfStepId(step: string): HTMLElement {
  const id = el('p', 'wf-stepid muted fs12', 'Step ID ');
  id.append(el('code', '', step));
  return id;
}

// The file that adds a step or a message, for whoever can edit as a link to its lines there. The browser
// follows the link; before that a plain click gives the history entry that is left the address of these
// details in Steps, so that Back opens them. A click with a key held, as for a new tab, leaves it as it is.
function wfFileOrigin(shown: WfShown, id: string, file: 'shared' | 'overlay'): HTMLElement {
  const entry = file === 'shared' ? WP_ALL : shown.workspace;
  const name = ED_TARGET.file(entry);
  if (!wf.canEdit) {
    return el('p', 'wf-origin', `Added in ${name}`);
  }
  const address = (params: Record<string, string>): string => `#workflow?${new URLSearchParams(params).toString()}`;
  const link = el('a', '', name);
  link.href = address({ ws: entry, view: 'yaml', step: id });
  link.dataset.wf = 'added-in';
  link.addEventListener('click', (event) => {
    if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && wf.workspace !== null) {
      history.replaceState(history.state, '', address({ ws: wf.workspace, step: id }));
    }
  });
  const origin = el('p', 'wf-origin', 'Added in ');
  origin.append(link);
  return origin;
}

// Links to steps, each with when it runs; open: what a click on one does.
function wfLinks(links: ReadonlyArray<{ key: string; name: string; when: string }>, open: (key: string) => void): HTMLElement {
  const list = el('ul', 'wf-acts');
  for (const { key, name, when } of links) {
    const item = el('li');
    const pick = button('wf-act', name, { wfact: key });
    pick.addEventListener('click', () => open(key));
    item.append(pick, ...(when === '' ? [] : [el('span', 'muted', ` ${when}`)]));
    list.append(item);
  }
  return list;
}

// The plan check's part with a link to each step that is on and reads the plan beside it; none without
// one. A click opens the step: on the rail the focus goes to its name, beside the text to its lines, in
// the comparison to its first value (cwStep), and where none of these is there to Back.
function wfAlsoReads(shown: WfShown, stage: WorkflowViewPlanningStage): HTMLElement[] {
  const links = (shown.planning?.steps ?? []).filter((step) => step.parent === stage.id && step.enabled).map((step) => ({ key: step.id, name: wpStepWords(step).name, when: '' }));
  return links.length === 0 ? [] : [wfPart('Also reads this plan', wfLinks(links, (key) => {
    if (cwShows()) {
      cwStep(key);
      return;
    }
    selectWorkflowStep(key, true);
    if (edOpen()) {
      yamlOpening();
      yamlSettled();
      fmDraw();
      yamlFocus();
    } else if (wfStepButton(key) === undefined) {
      byId('workflow').querySelector<HTMLElement>('[data-back]')?.focus();
    }
  }))];
}

// The details of what is selected, in order: what it does with its actor, when it runs, its
// settings, what a step that reads the plan costs or the plan check's links to those steps
// (wfAlsoReads), a planning stage's routes or a job step's routes and stops (wfStepStops), what the
// overlay may change, its origin, with Show step IDs its ID, and, but in the comparison, an added step's
// way out (wsRemoval). A message's are wlDetails.
function wfDetails(shown: WfShown, found: WfFound): HTMLElement[] {
  if (found.kind === 'message') {
    return wlDetails(shown, found.message);
  }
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
  const plans = step !== null && wpReadsPlan(step);
  const parts: HTMLElement[] = [purpose, el('p', 'wf-when', plans
    ? 'Runs whenever the plan check runs, at the same time and in a session of its own. A plan that needs no plan check starts without it.' : `Runs ${wfLower(when)}.`)];
  const settings = step === null ? wfStageSettings(shown, stage!) : wfStepSettings(shown, step);
  parts.push(wfPart(
    'Settings', ...fmLocked(shown, settings), ...wpPair(shown, found, settings), ...fmNoteApart(shown, wf.step),
    settings.length === 0 ? el('p', 'muted fs12', 'It has no settings of its own.') : fmRows(shown, found, settings),
  ));
  if (plans) {
    parts.push(wfPart('Cost', el('p', 'fs13', 'One more Claude session at every check of a plan. What it took stands on the ticket\'s page.')));
  }
  // The planning's routes and readers go by a stage's ID, which one after the job may have too.
  const landing = stage !== null && wlIsStage(shown, stage);
  parts.push(...(stage === null || landing ? [] : wfAlsoReads(shown, stage)));
  const routes = stage === null || landing ? [] : wfStageRoutes(shown, stage);
  if (routes.length > 0) {
    parts.push(wfPart('Routes', wfLines('wf-routes', routes)));
  }
  if (step !== null) {
    parts.push(...wfStepStops(shown, step, groups));
  }
  const paths = step === null ? stage!.overlay_paths : step.overlay_paths;
  const overlay = paths.length === 0 ? [el('p', 'muted fs12', landing ? wlMayChange(stage) : 'Nothing: the planning is the template\'s.')] : [el('p', 'fs12', `${wpAll() ? 'The shared settings' : 'A workspace overlay'} may change "a step's fields, an optional step on or off, a step added after a named one."`), (() => {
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
  parts.push(step?.origin !== 'inserted' ? el('p', 'wf-origin', 'Template step')
    : step.added_in == null ? el('p', 'wf-origin', 'Inserted step') : wfFileOrigin(shown, step.id, step.added_in));
  if (wp.ids) {
    parts.push(wfStepId(step === null ? stage!.id : step.id));
  }
  return step === null || wf.view === 'compare' ? parts : [...parts, ...wsRemoval(shown, step)];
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
  for (const { key, name, when, actors } of wlRows(shown)) {
    if (key !== null && actors.some((actor) => actor.token === 'you')) {
      links.push({ key, name, when });
    }
  }
  const lede = el('p', 'fs13', links.length === 0 ? 'Everything runs by itself. Select a step to see what drives it.' : 'Everything else runs by itself. Select a step to see what drives it.');
  return [el('h3', '', 'Where you act'), lede, wfLinks(links, (key) => selectWorkflowStep(key, true))];
}
