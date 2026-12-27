// skills.js, shows installed skills and where the active workflows use them.
// The view reads workflow and coordinator settings without changing them.
'use strict';

type SkUsed = 'all' | 'used' | 'unused';

// Read the list on demand and keep the last result in page memory. waiting: the last read has no answer
// yet. The error of the one before it stays meanwhile: the menu's line needs it, and the page says
// “Loading the skills…” in its place.
const sk: {
  data: SkillsPayload | null;
  error: string | null;
  waiting: boolean;
  load: number;
  filter: string;
  used: SkUsed;
  panelSkill: string | null;
  text: SkillText | null;
  textError: string | null;
  textLoad: number;
} = { data: null, error: null, waiting: false, load: 0, filter: '', used: 'all', panelSkill: null, text: null, textError: null, textLoad: 0 };

type SkSkill = SkillsPayload['skills'][number];

// Refresh the menu's count even if the user left the page during the read.
async function loadSkills(): Promise<void> {
  sk.load += 1;
  const load = sk.load;
  sk.waiting = true;
  renderSkills();
  try {
    const data = payload<SkillsPayload>(await getText('api/skills'));
    if (load !== sk.load) {
      return;
    }
    sk.data = data;
    sk.error = null;
  } catch (error) {
    if (load !== sk.load) {
      return;
    }
    sk.error = errorMessage(error);
  }
  sk.waiting = false;
  renderSettingsMenu();
  renderSkills();
}

// Retry goes while its read runs, and the heading has its focus. After another failure the new button
// gets it back, unless the user moved it or a later read took over.
async function retrySkills(): Promise<void> {
  const read = loadSkills();
  const load = sk.load;
  await read;
  if (load === sk.load && document.activeElement === byId('set-skills-title')) {
    byId('set-skills-body').querySelector<HTMLElement>('[data-sk="retry"]')?.focus();
  }
}

async function openSkillText(name: string): Promise<void> {
  sk.panelSkill = name;
  sk.text = null;
  sk.textError = null;
  sk.textLoad += 1;
  const load = sk.textLoad;
  renderSkills();
  byId('set-skills-body').querySelector<HTMLElement>('[data-sk="close"]')?.focus();
  try {
    const text = payload<SkillText>(await getText(`api/skills/${encodeURIComponent(name)}`));
    if (load === sk.textLoad) {
      sk.text = text;
    }
  } catch (error) {
    if (load === sk.textLoad) {
      sk.textError = errorMessage(error);
    }
  }
  if (load === sk.textLoad) {
    renderSkills();
  }
}

const skillTextShown = (): boolean => settingsShows('skills') && sk.panelSkill !== null;

function closeSkillText(): void {
  const name = sk.panelSkill;
  sk.panelSkill = null;
  sk.text = null;
  sk.textError = null;
  sk.textLoad += 1;
  renderSkills();
  [...byId('set-skills-body').querySelectorAll<HTMLElement>('[data-sk-open]')].find((node) => node.dataset.skOpen === name)?.focus();
}

// In use means a workflow step includes the skill in its active list.
const skillInUse = (skill: SkSkill): boolean => skill.used_by.length > 0;

function skillShown(skill: SkSkill): boolean {
  const filter = sk.filter.trim().toLowerCase();
  return (sk.used === 'all' || skillInUse(skill) === (sk.used === 'used'))
    && (filter === '' || skill.name.toLowerCase().includes(filter) || (skill.description ?? '').toLowerCase().includes(filter));
}

function filterSkills(data: SkillsPayload, body: HTMLElement): void {
  const shown = new Set(data.skills.filter(skillShown).map(({ name }) => name));
  for (const row of body.querySelectorAll<HTMLElement>('[data-sk-row]')) {
    row.hidden = !shown.has(row.dataset.skRow ?? '');
  }
  const none = body.querySelector<HTMLElement>('.sk-none');
  if (none !== null) {
    none.hidden = shown.size > 0;
  }
}

function skillFilters(data: SkillsPayload, body: HTMLElement): HTMLElement {
  const filter = el('input', 'sk-filter');
  filter.type = 'search';
  filter.value = sk.filter;
  filter.placeholder = 'Filter by name or description';
  filter.setAttribute('aria-label', 'Filter the skills');
  filter.dataset.sk = 'filter';
  filter.addEventListener('input', () => {
    sk.filter = filter.value;
    filterSkills(data, body);
  });
  const group = el('div', 'sk-used seg2');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'Skills in use');
  const used = data.skills.filter(skillInUse).length;
  const choices: ReadonlyArray<[SkUsed, string, number]> = [['all', 'All', data.skills.length], ['used', 'In use', used], ['unused', 'Not in use', data.skills.length - used]];
  for (const [value, label, count] of choices) {
    const choice = button(sk.used === value ? 'on' : '', `${label} `, { sk: `used:${value}` });
    choice.append(el('span', 'sk-count', String(count)));
    choice.setAttribute('aria-pressed', String(sk.used === value));
    choice.addEventListener('click', () => {
      sk.used = value;
      renderSkills();
    });
    group.append(choice);
  }
  const row = el('div', 'sk-filters');
  row.append(filter, group);
  return row;
}

// The workflow route reserves plan: for planning stages, so a workspace named plan uses text.
function skStepLink(text: string, name: string, step: string, workspace: string | undefined, key: string): HTMLElement | string {
  if (workspace === undefined || workspace === 'plan') {
    return text;
  }
  const link = el('a', 'linkish', text);
  link.href = `#workflow/${workspace}:${step}`;
  link.setAttribute('aria-label', `${name}, in the workflow of ${workspace}`);
  link.dataset.sk = key;
  return link;
}

function skPlaceName({ step, label, agent }: SkillPlace): string {
  const name = label ?? (Object.hasOwn(WP_COPY, step) ? WP_COPY[step]!.name : wpHuman(step));
  return agent === null ? name : `${name} (${WP_AGENTS[agent]!.name})`;
}

// Link to the selected workspace if it uses the skill in these steps, or the first that does.
function skUse(skill: string, { places, workspaces, all }: SkillUse): Array<HTMLElement | string> {
  const chosen = wf.chosen ?? store.get(WF_WORKSPACE_KEY);
  const workspace = workspaces.find((name) => name === chosen) ?? workspaces[0];
  return [
    ...places.flatMap((place, index) => {
      const name = skPlaceName(place);
      const link = skStepLink(name, name, place.step, workspace, `use:${skill}:${place.step}:${place.agent ?? ''}`);
      return index === 0 ? [link] : [', ', link];
    }),
    ` · ${all ? 'all workspaces' : workspaces.join(', ')}`,
  ];
}

// An absent entry in readable coordinator settings means the skill is on by default.
function skillsTable(data: SkillsPayload): HTMLElement {
  const states = 'error' in data.coordinator ? null : data.coordinator.skills;
  const table = el('table', 'sk-table');
  const headRow = el('tr');
  headRow.append(el('th', '', 'Skill'), el('th', '', 'Used by'), ...(states === null ? [] : [el('th', 'sk-role', 'Coordinator')]));
  const thead = el('thead');
  thead.append(headRow);
  const tbody = el('tbody');
  for (const skill of data.skills) {
    const row = el('tr');
    row.dataset.skRow = skill.name;
    const cell = el('td', 'sk-skill');
    const nameButton = button('linkish sk-name', skill.name, { skOpen: skill.name, sk: `open:${skill.name}` });
    nameButton.setAttribute('title', `Read ${skill.name}'s SKILL.md`);
    nameButton.addEventListener('click', () => void openSkillText(skill.name));
    cell.append(nameButton);
    if (skill.description !== null) {
      const description = el('div', 'sk-desc', firstLine(skill.description));
      description.setAttribute('title', skill.description);
      cell.append(description);
    }
    const meta = [skill.source, skill.updated?.slice(0, 10)].filter((part): part is string => typeof part === 'string' && part !== '');
    if (meta.length > 0) {
      cell.append(el('div', 'sk-meta muted', meta.join(' · ')));
    }
    const uses = el('td', 'sk-uses');
    for (const use of skill.used_by) {
      const line = el('div', 'sk-use');
      line.append(...skUse(skill.name, use));
      uses.append(line);
    }
    if (!skillInUse(skill)) {
      uses.append(el('span', 'muted', 'Not in use'));
    }
    row.append(cell, uses);
    if (states !== null) {
      row.append(el('td', 'sk-role', Object.hasOwn(states, skill.name) ? states[skill.name] : 'on'));
    }
    tbody.append(row);
  }
  table.append(thead, tbody);
  const wrap = el('div', 'sk-scroll');
  wrap.append(table);
  return wrap;
}

function skUnread(names: readonly string[]): HTMLElement {
  const line = el('p', 'fs13 sk-unread', 'Not counted here: ');
  names.forEach((name, index) => line.append(index === 0 ? '' : ', ', skStepLink(name, skPlaceName({ step: 'implement', label: null, agent: null }), 'implement', name, `unread:${name}`)));
  line.append(names.length === 1 ? '. Its workflow has a problem, which Workflows shows.' : '. Their workflows have a problem, which Workflows shows.');
  return line;
}

function skMissing(missing: SkillsPayload['missing']): HTMLElement[] {
  const list = el('ul', 'sk-missing');
  for (const { name, used_by: uses } of missing) {
    const item = el('li', '', name);
    uses.forEach((use, index) => item.append(index === 0 ? ' · ' : '; ', ...skUse(name, use)));
    list.append(item);
  }
  return [el('p', 'muted fs13', 'Not installed, so the steps go without them (npx skills add <source> installs one):'), list];
}

// Use textContent so a skill file cannot inject markup into the dashboard.
function skillPanel(name: string): HTMLElement {
  const panel = el('aside', 'sk-panel');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', `${name}: SKILL.md`);
  const top = el('div', 'sk-panel-head');
  const close = button('btn', 'Close', { sk: 'close' });
  close.setAttribute('title', 'Close (Esc)');
  close.addEventListener('click', closeSkillText);
  top.append(el('span', 'title', `${name} · SKILL.md`), close);
  panel.append(top);
  if (sk.textError !== null) {
    panel.append(el('p', 'err-text fs13', `The skill could not be read (${sk.textError}).`));
  } else if (sk.text === null) {
    panel.append(el('p', 'muted fs13', 'Loading…'));
  } else {
    panel.append(el('pre', 'sk-text', sk.text.text));
    if (sk.text.truncated) {
      panel.append(el('p', 'muted fs13', 'The file is longer: only its first 256 KB are shown.'));
    }
  }
  return panel;
}

function skillsList(data: SkillsPayload, body: HTMLElement): void {
  if (data.unread.length > 0) {
    body.append(skUnread(data.unread));
  }
  if (data.skills.length > 0) {
    body.append(skillFilters(data, body), skillsTable(data), el('p', 'muted fs13 sk-none', 'No skill passes the filter.'),
      el('p', 'muted fs13', 'To change a step\'s skills, open the step from this table and choose YAML. To change the list that all workspaces share, choose All workspaces there first; a workspace with a list of its own keeps it. '
        + 'A change counts for the jobs, plan checks and plan revisions that start after it, for ChatGPT at its next request, and for the planner in Claude Code from the next sf planner setup.'));
    filterSkills(data, body);
  } else {
    body.append(el('p', 'muted fs13', 'No skills installed: npx skills add <source> installs one.'));
  }
  body.append(el('p', 'muted fs13 sk-coordinator', `Coordinator: ${'error' in data.coordinator ? data.coordinator.error.message
    : `what Claude Code has on in the ${data.coordinator.workspace} checkout. Change it there with /skills.`}`));
  if (data.missing.length > 0) {
    body.append(...skMissing(data.missing));
  }
}

function renderSkills(): void {
  if (!settingsShows('skills')) {
    return;
  }
  const page = byId('set-skills-body');
  const body = el('div', 'sk-body');
  if (sk.error !== null && !sk.waiting) {
    const card = el('div', 'card2');
    const retry = button('btn', 'Retry', { sk: 'retry' });
    retry.addEventListener('click', () => void retrySkills());
    card.append(el('p', 'err-text fs13', `The skills could not be read (${sk.error}).`), retry);
    body.append(card);
  } else if (sk.error !== null || sk.data === null) {
    body.append(el('p', 'muted fs13', 'Loading the skills…'));
  }
  if (sk.data !== null) {
    skillsList(sk.data, body);
  }
  // Restore focus by data-sk because the redraw replaces the controls. The heading takes it from a Retry
  // that is gone; closing the panel leaves the heading alone, which would scroll the list to its top.
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.sk : undefined;
  page.replaceChildren(body, ...(sk.panelSkill === null ? [] : [skillPanel(sk.panelSkill)]));
  if (focused !== undefined) {
    const again = [...page.querySelectorAll<HTMLElement>('[data-sk]')].find((node) => node.dataset.sk === focused);
    (again ?? (focused === 'retry' ? byId('set-skills-title') : null))?.focus();
  }
}
