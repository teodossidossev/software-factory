// skills.js, shows installed skills and where the active workflows use them.
// The view reads workflow and coordinator settings without changing them.
'use strict';

type SkUsed = 'all' | 'used' | 'unused';

// Read the list on demand and keep the last result in page memory. waiting: the last read has no answer
// yet. The error of the one before it stays meanwhile: the menu's line needs it, and the page says
// “Loading the skills…” in its place. reading: the skill whose SKILL.md is open under its row.
const sk: {
  data: SkillsPayload | null;
  error: string | null;
  waiting: boolean;
  load: number;
  filter: string;
  used: SkUsed;
  reading: string | null;
  text: SkillText | null;
  textError: string | null;
  textLoad: number;
} = { data: null, error: null, waiting: false, load: 0, filter: '', used: 'used', reading: null, text: null, textError: null, textLoad: 0 };

type SkSkill = SkillsPayload['skills'][number];

// The two reviews by the names of who reads: the workflow pages call them otherwise in WP_COPY.
const SK_STEPS: Readonly<Record<string, string>> = { codex_gate: 'Codex check', claude_review: 'Claude\'s review' };
// What the coordinator's session does with a skill that is not simply on.
const SK_COORDINATOR: Readonly<Record<Exclude<CoordinatorOverride, 'on'>, string>> = {
  off: 'The coordinator does not use it', 'name-only': 'The coordinator sees its name alone', 'user-invocable-only': 'Only the user can call it',
};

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

const skillName = (name: string | null): HTMLElement | undefined =>
  [...byId('set-skills-body').querySelectorAll<HTMLElement>('[data-sk-open]')].find((node) => node.dataset.skOpen === name);

async function openSkillText(name: string): Promise<void> {
  dropSkillText();
  sk.reading = name;
  const load = sk.textLoad;
  renderSkills();
  // A long text that was open above is gone, which can move the name out of sight.
  skillName(name)?.scrollIntoView({ block: 'nearest' });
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

const skillTextShown = (): boolean => settingsShows('skills') && sk.reading !== null;

// No skill is read any more. The answer to a read under way is dropped.
function dropSkillText(): void {
  sk.reading = null;
  sk.text = null;
  sk.textError = null;
  sk.textLoad += 1;
}

function closeSkillText(): void {
  const name = sk.reading;
  dropSkillText();
  renderSkills();
  skillName(name)?.focus();
}

// A skill that the list does not hold or a filter hides is not read either.
function dropHiddenText(data: SkillsPayload): void {
  if (sk.reading !== null && !data.skills.some((skill) => skill.name === sk.reading && skillShown(skill))) {
    dropSkillText();
  }
}

// In use means a workflow step includes the skill in its active list.
const skillInUse = (skill: SkSkill): boolean => skill.used_by.length > 0;

function skillShown(skill: SkSkill): boolean {
  const filter = sk.filter.trim().toLowerCase();
  return (sk.used === 'all' || skillInUse(skill) === (sk.used === 'used'))
    && (filter === '' || skill.name.toLowerCase().includes(filter) || (skill.description ?? '').toLowerCase().includes(filter));
}

// Changes the rows in place, so that the field keeps its caret while the user types.
function filterSkills(data: SkillsPayload, body: HTMLElement): void {
  dropHiddenText(data);
  if (sk.reading === null) {
    body.querySelector('.sk-read')?.remove();
    body.querySelector('[data-sk-open][aria-expanded="true"]')?.setAttribute('aria-expanded', 'false');
  }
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
  const name = label ?? (Object.hasOwn(SK_STEPS, step) ? SK_STEPS[step]! : Object.hasOwn(WP_COPY, step) ? WP_COPY[step]!.name : wpHuman(step));
  return agent === null ? name : `${name} (${WP_AGENTS[agent]!.name})`;
}

// Link to the selected workspace if it uses the skill in these steps, or the first that does.
function skUse(skill: string, { places, workspaces, all }: SkillUse): Array<HTMLElement | string> {
  const chosen = wf.chosen ?? store.get(WF_WORKSPACE_KEY);
  const workspace = workspaces.find((name) => name === chosen) ?? workspaces[0];
  return [
    ...places.flatMap((place, index) => {
      const name = skPlaceName(place);
      // Two lines of a skill can have the same step, each for other workspaces.
      const link = skStepLink(name, name, place.step, workspace, `use:${skill}:${place.step}:${place.agent ?? ''}:${workspace ?? ''}`);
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
  headRow.append(el('th', 'sk-skill', 'Skill'), el('th', '', 'Used by'));
  const thead = el('thead');
  thead.append(headRow);
  const tbody = el('tbody');
  for (const skill of data.skills) {
    const row = el('tr');
    row.dataset.skRow = skill.name;
    const cell = el('td', 'sk-skill');
    const nameButton = button('linkish sk-name', skill.name, { skOpen: skill.name, sk: `open:${skill.name}` });
    const open = sk.reading === skill.name;
    nameButton.setAttribute('title', `Read ${skill.name}'s SKILL.md`);
    nameButton.setAttribute('aria-expanded', String(open));
    nameButton.addEventListener('click', () => (sk.reading === skill.name ? closeSkillText() : void openSkillText(skill.name)));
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
    const state = states !== null && Object.hasOwn(states, skill.name) ? states[skill.name]! : 'on';
    if (state !== 'on') {
      cell.append(el('div', 'sk-meta sk-state muted', SK_COORDINATOR[state]));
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
    tbody.append(row, ...(open ? [skillReading(skill.name)] : []));
  }
  table.append(thead, tbody);
  const wrap = el('div', 'sk-box');
  wrap.append(table);
  return wrap;
}

function skUnread(names: readonly string[]): HTMLElement {
  const line = el('p', 'fs13 sk-unread', 'Not counted here: ');
  names.forEach((name, index) => line.append(index === 0 ? '' : ', ', skStepLink(name, skPlaceName({ step: 'implement', label: null, agent: null }), 'implement', name, `unread:${name}`)));
  line.append(names.length === 1 ? '. Its workflow has a problem, which Workflows shows.' : '. Their workflows have a problem, which Workflows shows.');
  return line;
}

function skMissing(missing: SkillsPayload['missing']): HTMLElement {
  const list = el('ul');
  for (const { name, used_by: uses } of missing) {
    const item = el('li');
    item.append(el('b', '', name), ' is not installed, so these steps go without it: ');
    uses.forEach((use, index) => item.append(index === 0 ? '' : '; ', ...skUse(name, use)));
    list.append(item);
  }
  const box = el('div', 'sk-missing');
  box.append(list, el('p', 'muted', `npx skills add <source> installs ${missing.length === 1 ? 'it' : 'one'}.`));
  return box;
}

// The row under an open skill. Use textContent so a skill file cannot inject markup into the dashboard.
function skillReading(name: string): HTMLElement {
  const cell = el('td');
  cell.setAttribute('colspan', '2');
  const top = el('div', 'sk-read-head');
  const close = button('btn btn-sm', 'Close', { sk: 'close' });
  close.setAttribute('title', 'Close (Esc)');
  close.setAttribute('aria-label', `Close ${name}'s SKILL.md`);
  close.addEventListener('click', closeSkillText);
  top.append(el('span', 'muted', 'SKILL.md'), close);
  cell.append(top);
  if (sk.textError !== null) {
    cell.append(el('p', 'err-text fs13', `The skill could not be read (${sk.textError}).`));
  } else if (sk.text === null) {
    cell.append(el('p', 'muted fs13', 'Loading…'));
  } else {
    const text = el('pre', 'sk-text', sk.text.text);
    // A box that can have the focus scrolls with the keys.
    text.setAttribute('tabindex', '0');
    text.setAttribute('role', 'region');
    text.setAttribute('aria-label', `${name}: SKILL.md`);
    text.dataset.sk = 'text';
    cell.append(text);
    if (sk.text.truncated) {
      cell.append(el('p', 'muted fs13', 'The file is longer: only its first 256 KB are shown.'));
    }
  }
  const row = el('tr', 'sk-read');
  row.append(cell);
  return row;
}

function skHelpLink(text: string, address: string, key: string): HTMLElement {
  const link = el('a', 'linkish', text);
  link.href = address;
  link.dataset.sk = key;
  return link;
}

// #workflow opens the entry last chosen on that page, and the link has its name.
function skHelp(data: SkillsPayload, open: boolean): HTMLElement {
  const help = el('details', 'sk-help');
  help.open = open;
  const summary = el('summary', '', 'How to change the skills of a step');
  summary.dataset.sk = 'help';
  const workspace = wf.chosen ?? store.get(WF_WORKSPACE_KEY);
  const where = el('p');
  where.append('A step\'s skills are chosen in its workflow\'s YAML and shown on ',
    skHelpLink(workspace === null ? 'Workflow settings' : wfSettingsName(workspace, wfDefaultOf(workspace)), '#workflow', 'help:workflow'), '.');
  const how = el('p');
  how.append(`To change a step's skills, open the step ${data.skills.length > 0 ? 'from this table' : 'there'} and choose YAML. To change the list that all workspaces share, open `,
    skHelpLink(WF_SHARED_NAME, wflSettings(WP_ALL), 'help:shared'), ' and choose YAML there; a workspace with a list of its own keeps it. '
    + 'A change counts for the jobs, plan checks and plan revisions that start after it, for ChatGPT at its next request, and for the planner in Claude Code from the next sf planner setup.');
  help.append(summary, where, how);
  if (!('error' in data.coordinator)) {
    help.append(el('p', '', `Coordinator: what Claude Code has on in the ${data.coordinator.workspace} checkout. Change it there with /skills.`));
  }
  return help;
}

function skillsList(data: SkillsPayload, body: HTMLElement, helpOpen: boolean): void {
  if (data.missing.length > 0) {
    body.append(skMissing(data.missing));
  }
  if (data.unread.length > 0) {
    body.append(skUnread(data.unread));
  }
  if (data.skills.length > 0) {
    body.append(skillFilters(data, body), skillsTable(data), el('p', 'muted fs13 sk-none', 'No skill passes the filter.'));
    filterSkills(data, body);
  } else {
    body.append(el('p', 'muted fs13', 'No skills installed: npx skills add <source> installs one.'));
  }
  body.append(skHelp(data, helpOpen));
  if ('error' in data.coordinator) {
    body.append(el('p', 'muted fs13 sk-coordinator', `Coordinator: ${data.coordinator.error.message}`));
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
  // The redraw replaces the controls, the help and the text's box: what the reader did with them is kept.
  const help = page.querySelector('.sk-help');
  const read = page.querySelector('.sk-text')?.scrollTop ?? 0;
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.sk : undefined;
  if (sk.data !== null) {
    dropHiddenText(sk.data);
    skillsList(sk.data, body, isTag(help, 'details') && help.open);
  }
  page.replaceChildren(body);
  const text = page.querySelector('.sk-text');
  if (text !== null) {
    text.scrollTop = read;
  }
  // The focus goes to the same control, found by its data-sk, without a scroll of the page. The filter
  // takes it from one that is gone or hidden, and the heading from a Retry or where there is no filter.
  if (focused !== undefined) {
    const controls = [...page.querySelectorAll<HTMLElement>('[data-sk]')].filter((node) => node.closest('[hidden]') === null);
    const find = (key: string): HTMLElement | undefined => controls.find((node) => node.dataset.sk === key);
    (find(focused) ?? (focused === 'retry' ? undefined : find('filter')) ?? byId('set-skills-title')).focus({ preventScroll: true });
  }
}
