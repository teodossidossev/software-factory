// skills.js, the dashboard's script after engine.js (DASHBOARD_SCRIPTS in src/dashboard.ts), built from
// web/skills.ts into dist/web/: the Skills section of Settings (#settings/skills, settings.js), its
// filter by name or description and its Refresh (settings.js binds it). One row per installed skill
// (GET api/skills) with one checkbox, the coordinator's, the Claude Code session in the factory's own
// checkout: its list is the skills that are on in Claude Code's skillOverrides there. A click sends the
// new list at once (PUT api/skills/roles/coordinator), every box disabled while it is sent; a refusal
// or a network error puts the box back, shows the message next to the table and reads the list
// again. A name-only or user-invocable-only skill is an indeterminate box with the value in its title,
// which a click sets on; a column the server could not read has the reason in its head's title and no
// boxes. The agents' skills are chosen in the workflow's YAML, by step, and shown on the Workflow page
// alone. A skill's name opens its SKILL.md (GET api/skills/<name>) in a side
// panel as plain text, never as HTML. A classic script, loaded in order with defer, sharing the
// page's globals with the others. This file has no import or export on purpose: the compiler keeps
// it a script, so its top-level names stay the page's globals.
'use strict';

// The Skills section: the list as last read (or as the last PUT answered), a read's error, the read
// under way, the filter, the PUT under way (the coordinator's list sent; one at
// a time, so no two answers race), the message of the last switch that failed, and the side panel:
// the skill shown, its text or error, the read under way. In page memory only; read when Settings
// opens and on Refresh, never on a timer.
const sk: {
  data: SkillsPayload | null;
  error: string | null;
  load: number;
  filter: string;
  sending: string[] | null;
  message: string | null;
  panelSkill: string | null;
  text: SkillText | null;
  textError: string | null;
  textLoad: number;
} = { data: null, error: null, load: 0, filter: '', sending: null, message: null, panelSkill: null, text: null, textError: null, textLoad: 0 };

// One read of the list; its answer is applied only when it is the last read and no PUT was
// answered since it started (a PUT's answer counts as a read: switchSkill).
async function loadSkills(): Promise<void> {
  sk.load += 1;
  const load = sk.load;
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
  renderSkills();
}

// The coordinator's stored list: the skills that are on (none when its column could not be read).
function storedList({ coordinator }: SkillsPayload): string[] {
  return 'error' in coordinator ? [] : Object.keys(coordinator.skills).filter((name) => coordinator.skills[name] === 'on');
}

// The list the page shows: the one being sent, else the one stored.
const shownList = (data: SkillsPayload): string[] => sk.sending ?? storedList(data);

// A skill's coordinator override that is neither on nor off (name-only, user-invocable-only); null otherwise.
function partialOverride(data: SkillsPayload, name: string): string | null {
  const value = 'error' in data.coordinator ? undefined : data.coordinator.skills[name];
  return value === 'name-only' || value === 'user-invocable-only' ? value : null;
}

// A box clicked: the coordinator's list with the skill added at its end or taken out, sent at once; the
// boxes show that list and are disabled until the answer. The answer is the list
// the server stored, and outdates a read under way; a failure puts the box back (the list as it
// was), shows the message and reads the list again, in case a request that failed on the way had
// been stored.
async function switchSkill(name: string, on: boolean): Promise<void> {
  const data = sk.data;
  if (data === null || sk.sending !== null) {
    renderSkills();
    return;
  }
  const list = storedList(data).filter((other) => other !== name);
  const skills = on ? [...list, name] : list;
  sk.sending = skills;
  sk.message = null;
  renderSkills();
  try {
    const stored = await post('api/skills/roles/coordinator', { skills }, 'PUT');
    sk.load += 1;
    sk.data = stored as SkillsPayload;
    sk.error = null;
    sk.sending = null;
  } catch (error) {
    sk.sending = null;
    sk.message = `${name} for Coordinator was not ${on ? 'switched on' : 'switched off'}: ${errorMessage(error)}`;
    void loadSkills();
  }
  renderSkills();
}

// The skill's SKILL.md in the side panel, read once per opening.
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

// Whether the side panel is open (Escape closes it before it leaves the page: routing.js onKey).
const skillTextShown = (): boolean => ui.screen === 'settings' && sk.panelSkill !== null;

// Closes the side panel, the focus back on the skill's name.
function closeSkillText(): void {
  const name = sk.panelSkill;
  sk.panelSkill = null;
  sk.text = null;
  sk.textError = null;
  sk.textLoad += 1;
  renderSkills();
  [...byId('set-skills-body').querySelectorAll<HTMLElement>('[data-sk-open]')].find((node) => node.dataset.skOpen === name)?.focus();
}

// Whether a skill passes the filter: its name or description holds the filter's words, any case.
function skillMatches(skill: SkillRow): boolean {
  const filter = sk.filter.trim().toLowerCase();
  return filter === '' || skill.name.toLowerCase().includes(filter) || (skill.description ?? '').toLowerCase().includes(filter);
}

// The coordinator's box for a skill, labelled for screen readers; disabled while a list is sent. The
// box of a skill neither on nor off is indeterminate, the value in its title.
function skillBox(name: string, data: SkillsPayload): HTMLInputElement {
  const box = el('input', 'sk-box');
  box.type = 'checkbox';
  box.checked = shownList(data).includes(name);
  const partial = box.checked ? null : partialOverride(data, name);
  if (partial !== null) {
    box.indeterminate = true;
    box.setAttribute('title', `${partial} in Claude Code's skillOverrides; a click switches it on`);
  }
  box.disabled = sk.sending !== null;
  box.setAttribute('aria-label', `${name} for Coordinator`);
  box.dataset.sk = `box:coordinator:${name}`;
  box.addEventListener('change', () => void switchSkill(name, box.checked));
  return box;
}

// The table: the skill (its name, a link to its SKILL.md; its description's first line, the whole
// on hover; its source and updated date, muted), then the coordinator's box, its head with the count.
function skillsTable(data: SkillsPayload): HTMLElement {
  const table = el('table', 'sk-table');
  const headRow = el('tr');
  const unread = 'error' in data.coordinator ? data.coordinator.error.message : null;
  const head = el('th', 'sk-role', 'Coordinator');
  if (unread === null) {
    head.append(' ', el('span', 'sk-count', String(shownList(data).length)));
  } else {
    head.setAttribute('title', unread);
  }
  head.append(el('span', 'sk-note', 'Claude Code in your terminal'));
  headRow.append(el('th', '', 'Skill'), head);
  const thead = el('thead');
  thead.append(headRow);
  const tbody = el('tbody');
  for (const skill of data.skills) {
    const row = el('tr');
    row.dataset.skRow = skill.name;
    row.hidden = !skillMatches(skill);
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
    const boxCell = el('td', 'sk-role');
    if (unread === null) {
      boxCell.append(skillBox(skill.name, data));
    }
    row.append(cell, boxCell);
    tbody.append(row);
  }
  table.append(thead, tbody);
  const wrap = el('div', 'sk-scroll');
  wrap.append(table);
  return wrap;
}

// The side panel: the skill's SKILL.md as text (textContent: never read as HTML), Close and Esc.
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

// The Skills section of Settings, drawn while Settings shows.
function renderSkills(): void {
  if (ui.screen !== 'settings') {
    return;
  }
  const page = byId('set-skills-body');
  const data = sk.data;
  const body = el('div', 'sk-body');
  if (sk.error !== null) {
    const card = el('div', 'card2');
    const retry = button('btn', 'Retry', { sk: 'retry' });
    retry.addEventListener('click', () => void loadSkills());
    card.append(el('p', 'err-text fs13', `The skills could not be read (${sk.error}).`), retry);
    body.append(card);
  }
  if (data === null) {
    if (sk.error === null) {
      body.append(el('p', 'muted fs13', 'Loading the skills…'));
    }
  } else {
    const filter = el('input', 'sk-filter');
    filter.type = 'search';
    filter.value = sk.filter;
    filter.placeholder = 'Filter by name or description';
    filter.setAttribute('aria-label', 'Filter the skills');
    filter.dataset.sk = 'filter';
    filter.addEventListener('input', () => {
      sk.filter = filter.value;
      for (const row of page.querySelectorAll<HTMLElement>('[data-sk-row]')) {
        const skill = sk.data?.skills.find((one) => one.name === row.dataset.skRow);
        row.hidden = skill === undefined || !skillMatches(skill);
      }
    });
    body.append(filter);
    if (sk.message !== null) {
      const message = el('p', 'err-text fs13 sk-message', sk.message);
      message.setAttribute('role', 'alert');
      body.append(message);
    }
    body.append(data.skills.length > 0 ? skillsTable(data) : el('p', 'muted fs13', 'No skills installed: npx skills add <source> installs one.'));
    const coordinator = data.coordinator;
    body.append(el('p', 'muted fs13 sk-coordinator', 'error' in coordinator
      ? `Coordinator (Claude Code): ${coordinator.error.message}`
      : `The coordinator's choice is Claude Code's skillOverrides in the ${coordinator.workspace} checkout's .claude/settings.local.json; it applies to the next Claude Code session there (or after /skills).`));
  }
  // The focus stays on the control it was on.
  const active = document.activeElement;
  const focused = active !== null && page.contains(active) && hasDataset(active) ? active.dataset?.sk : undefined;
  page.replaceChildren(body, ...(sk.panelSkill === null ? [] : [skillPanel(sk.panelSkill)]));
  if (focused !== undefined) {
    [...page.querySelectorAll<HTMLElement>('[data-sk]')].find((node) => node.dataset.sk === focused)?.focus();
  }
}
