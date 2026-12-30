// workflow-details.js, workflow details beside the rail. Render values from the server as text.
'use strict';

const wfLower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;

function wfLines(className: string, lines: readonly string[]): HTMLElement {
  const list = el('ul', className);
  list.append(...lines.map((line) => el('li', '', line)));
  return list;
}

// Include enclosing groups so readers see the group routes and stops that apply to this step.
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

function wfStageRoutes(shown: WfShown, stage: WorkflowViewPlanningStage): string[] {
  const stages = shown.planning?.stages ?? [];
  const label = (id: string): string => stages.find((item) => item.id === id)?.label ?? wpHuman(id);
  return stages.filter((item) => item.loop !== null && (item.id === stage.id || item.loop.to === stage.id)).map((item) => {
    const loop = item.loop!;
    return `${item.label}: back to ${label(loop.to)}, ${wpNoRounds(loop) ?? `up to ${loop.rounds} round${loop.rounds === 1 ? '' : 's'}`}.`;
  });
}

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

const wfName = (found: WfFound): string => (found.kind === 'stage' ? found.stage.label : found.kind === 'message' ? wpHuman(found.message.id) : wpStepWords(found.step).name);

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

// The line names the settings that add the step and leads to their YAML, which names the file.
// A plain click records the Steps panel in history so Back reopens it after viewing YAML.
// Modified clicks keep the current history entry.
function wfFileOrigin(shown: WfShown, id: string, file: 'shared' | 'overlay'): HTMLElement {
  const entry = file === 'shared' ? WP_ALL : shown.workspace;
  const name = wfSettingsName(entry, wfDefaultOf(entry));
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

type WfLink = { key: string; name: string };
function wfLinks(links: readonly WfLink[], open: (key: string) => void): HTMLElement {
  const list = el('ul', 'wf-acts');
  for (const { key, name } of links) {
    const item = el('li');
    const pick = button('wf-act', name, { wfact: key });
    pick.addEventListener('click', () => open(key));
    item.append(pick);
    list.append(item);
  }
  return list;
}

// In Steps, focus the page's heading if there is no button for the linked step.
function wfAlsoReads(shown: WfShown, stage: WorkflowViewPlanningStage, onSelect?: (key: string) => void): HTMLElement[] {
  const links = (shown.planning?.steps ?? []).filter((step) => step.parent === stage.id && step.enabled).map((step) => ({ key: step.id, name: wpStepWords(step).name }));
  return links.length === 0 ? [] : [wfPart('Also reads this plan', wfLinks(links, onSelect ?? ((key) => {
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
      wfHeading()?.focus();
    }
  })))];
}

// The values without the controls that choose them, each with what it means.
function wfValues(shown: WfShown, found: WfFound, rows: readonly WfSettingRow[]): HTMLElement {
  const list = el('dl', 'wf-dl');
  for (const [name, text, at] of rows) {
    const value = el('dd', '', text);
    const means = at === undefined ? null : wpMeaning(shown, found, at);
    if (means !== null) {
      value.append(el('p', 'muted fs12', means));
    }
    list.append(el('dt', '', name), value);
  }
  return list;
}

// With onSelect the details are read-only and belong to another page than the settings. They have
// no controls, no notes of a draft and nothing about a settings file, and a link to a step calls it.
function wfDetails(shown: WfShown, found: WfFound, onSelect?: (key: string) => void): HTMLElement[] {
  const readOnly = onSelect !== undefined;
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
  // A sequential branch shares the group's parallel timing, while its steps run in order.
  const branch = inParallel && groups.at(-1)?.kind === 'sequential';
  const when = words.when !== '' ? words.when : branch ? 'in order within its branch, beside the group\'s other branches' : inParallel ? 'at once with the other steps of its group' : 'in sequence';
  const plans = step !== null && wpReadsPlan(step);
  const parts: HTMLElement[] = [purpose, el('p', 'wf-when', plans
    ? 'Runs whenever the plan check runs, at the same time and in a session of its own. A plan that needs no plan check starts without it.' : `Runs ${wfLower(when)}.`)];
  const settings = step === null ? wfStageSettings(shown, stage!) : wfStepSettings(shown, step);
  parts.push(wfPart(
    'Settings', ...(readOnly ? [] : [...fmLocked(shown, settings), ...wpPair(shown, found, settings), ...fmNoteApart(shown, wf.step)]),
    settings.length === 0 ? el('p', 'muted fs12', 'It has no settings of its own.') : readOnly ? wfValues(shown, found, settings) : fmRows(shown, found, settings),
  ));
  if (plans) {
    parts.push(wfPart('Cost', el('p', 'fs13', `One more ${step?.executor_handler === 'codex' ? 'Codex' : 'Claude'} session at every check of a plan. What it took stands on the ticket's page.`)));
  }
  // After-job stages can share IDs with planning stages. Skip planning routes and readers for them.
  const landing = stage !== null && wlIsStage(shown, stage);
  parts.push(...(stage === null || landing ? [] : wfAlsoReads(shown, stage, onSelect)));
  const routes = stage === null || landing ? [] : wfStageRoutes(shown, stage);
  if (routes.length > 0) {
    parts.push(wfPart('Routes', wfLines('wf-routes', routes)));
  }
  if (step !== null) {
    parts.push(...wfStepStops(shown, step, groups));
  }
  const id = wp.ids ? [wfStepId(step === null ? stage!.id : step.id)] : [];
  if (readOnly) {
    return [...parts, ...id];
  }
  const paths = step === null ? stage!.overlay_paths : step.overlay_paths;
  const overlay = paths.length === 0 ? [el('p', 'muted fs12', landing ? wlMayChange(stage) : 'Nothing: the planning is the template\'s.')] : [el('p', 'fs12', `${wpAll() ? 'The shared settings' : 'A workspace overlay'} may change "a step's fields, an optional step on or off, a step added after a named one."`), (() => {
    const list = el('ul', 'wf-paths');
    list.append(...paths.map((path) => {
      const item = el('li');
      item.append(el('code', '', path));
      // A command and a question before Implement have this path wherever they stand, so no entry is named.
      if (step !== null && (path === 'insert_after[].step' || (path === 'insert_before[].step' && step.action_handler === 'skill'))) {
        // Respect Show step IDs in the overlay hint too.
        item.append(document.createTextNode(` (the entry whose step.id is ${wp.ids ? step.id : 'this step\'s ID'})`));
      }
      return item;
    }));
    return list;
  })()];
  parts.push(wfPart(`What the ${wpAll() ? 'shared settings' : 'workspace overlay'} may change`, ...overlay));
  parts.push(step?.origin !== 'inserted' ? el('p', 'wf-origin', 'Template step')
    : step.added_in == null ? el('p', 'wf-origin', 'Inserted step') : wfFileOrigin(shown, step.id, step.added_in), ...id);
  return step === null || wf.view === 'compare' ? parts : [...parts, ...wsRemoval(shown, step)];
}

const WF_CHOOSE = 'Choose a step';
// What the panel shows until a step is chosen: links to the steps where the user acts.
function wfChooseStep(shown: WfShown): HTMLElement[] {
  const links: WfLink[] = [];
  for (const row of wpPlanningRows(shown)) {
    const stage = shown.planning!.stages.find((item) => item.id === row.id)!;
    if (row.key !== null && (stage.user || row.subs.some((sub) => 'stage' in sub && sub.stage.user))) {
      links.push({ key: row.key, name: row.name });
    }
  }
  for (const row of wpJobRows(shown).rows) {
    const subs = row.subs.flatMap((sub) => ('step' in sub ? [[sub.key, wpStepActor(sub.step), wpStepWords(sub.step).name] as const] : []));
    for (const [key, actor, name] of row.key !== null ? [[row.key, row.actors[0], row.name] as const, ...subs] : row.cards.map((card) => [card.key, card.actor, card.name] as const)) {
      if (actor?.token === 'you') {
        links.push({ key, name });
      }
    }
  }
  for (const { key, name, actors } of wlRows(shown)) {
    if (key !== null && actors.some((actor) => actor.token === 'you')) {
      links.push({ key, name });
    }
  }
  const lede = el('p', 'fs13', links.length === 0 ? 'Everything runs by itself. Select a step to see what drives it.' : 'Everything else runs by itself. Select a step to see what drives it.');
  return [el('h3', '', WF_CHOOSE), lede, wfLinks(links, (key) => selectWorkflowStep(key, true))];
}
