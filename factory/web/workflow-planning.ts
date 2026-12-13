// workflow-planning.js, the dashboard's script right after workflow-graph.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-planning.ts into dist/web/: the Workflow page's
// Planning band, the stages before the job as the template describes them (the projection's
// planning, src/dashboard-workflow.ts), drawn above the job by workflow-view.js and read-only. One
// vertical rail with a dot per stage: a 'Planning' heading with its one-line note; each top-level
// stage a row with its plain-language name, who acts as small coloured tags (the dashboard's actor
// tokens: --a-you, --a-claude, --a-codex, --a-impl, --a-factory, ChatGPT --ws-teal), when it runs,
// what it does and its short facts; a stage run within another an indented sub-step of that row.
// The user's stages have a ring dot, optional ones a dashed ring. A loop is a dashed bracket in the
// left gutter from its stage back to the stage it returns to, with an arrowhead there, and its label
// in the stage ('Back to the plan check, up to N rounds', N the workspace's value; 'off in this
// workspace' where the workspace turns it off or sets no cap). Then the Start
// gate: a full-width rule with a dark pill, between the band and the job. Step IDs show only behind
// 'Show step IDs'; no setting is named on the canvas: a stage's name opens its detail, the settings
// it reads with the code that reads them and what it records with the code that writes it, and for
// the plan check the workspace's own settings (who checks, the automatic checks, each provider's
// model and effort), each value with its source: "Workspace overlay" when the overlay states it,
// "inherited from" its setting or the default otherwise; for the plan revision its settings by name
// (on or off, rounds, who revises, Codex's model and effort, force_majors), each value with its
// source: "Workspace overlay", workspaces.json, the setting it inherits or the default with what
// sets it; the plan check's row says the overlay's choice in words,
// and its tags and agent-named facts follow who checks in the workspace (wpActors, wpFacts). The
// stages are shown in their declared order (the schema keeps a stage's sub-stages right after it).
// Every string of the answer is set as text. A classic
// script, loaded in order with defer, sharing the page's globals with the others. This file has no
// import or export on purpose: the compiler keeps it a script, so its top-level names stay the
// page's globals.
'use strict';

// The band's state while the dashboard is open: whether the step IDs show, the stages whose detail
// is open, and the workspace the band is drawn for (its plan check's settings).
const wp: { ids: boolean; open: Set<string>; workspace: string | null } = { ids: false, open: new Set(), workspace: null };

// Who acts, as a tag: its words and its actor token's class (wp-a-<token>).
type WpActor = { name: string; token: 'you' | 'chatgpt' | 'claude' | 'codex' | 'impl' | 'factory' | 'other' };

const WP_AGENTS: Readonly<Record<string, WpActor>> = {
  chatgpt: { name: 'ChatGPT', token: 'chatgpt' },
  claude: { name: 'Claude', token: 'claude' },
  codex: { name: 'Codex', token: 'codex' },
  implement: { name: 'Implementer', token: 'impl' },
};

// An executor as the actor it shows: the user for a human one, the factory for a builtin or a
// command, an agent by its handler (any other agent by its handler's name, untinted).
function wpActor(executor: WorkflowViewPlanningStage['executors'][number]): WpActor {
  if (executor.kind === 'human') {
    return { name: 'You', token: 'you' };
  }
  if (executor.kind !== 'agent') {
    return { name: 'Factory', token: 'factory' };
  }
  return Object.hasOwn(WP_AGENTS, executor.handler) ? WP_AGENTS[executor.handler]! : { name: executor.handler, token: 'other' };
}

// The agents the plan check's policy makes check, by handler, the leading one first: the overlay's
// executor (claude, codex, both: Claude leading), else the default rule's Claude with Codex beside it
// unless SF_TASK_CHECK_CODEX is off (when its value is not known, Codex may join).
function wpPolicyAgents(policy: WorkflowViewCheckPolicy): string[] {
  const executor = policy.executor.value;
  if (executor === 'claude' || executor === 'codex') {
    return [executor];
  }
  return executor === 'both' || policy.codex_beside?.value !== 'off' ? ['claude', 'codex'] : ['claude'];
}

// The stage's actors, each once: for the plan check, the agents its policy makes check
// (wpPolicyAgents) and then its executors that are no agent; for any other stage its executors, in
// their order.
function wpActors(stage: WorkflowViewPlanningStage): WpActor[] {
  const executors = stage.policy === null ? stage.executors
    : [...wpPolicyAgents(stage.policy).map((handler) => ({ kind: 'agent' as const, handler })), ...stage.executors.filter((executor) => executor.kind !== 'agent')];
  const actors = executors.map(wpActor);
  return actors.filter((actor, index) => actors.findIndex((other) => other.name === actor.name) === index);
}

// The stage's facts as its row shows them. The plan check's facts named after an agent (Claude,
// Codex) describe the default rule: shown only while that rule decides and the agent checks
// (wpPolicyAgents); a workspace's own choice is said in the row's "In this workspace" fact instead.
function wpFacts(stage: WorkflowViewPlanningStage): WorkflowViewPlanningStage['facts'] {
  const policy = stage.policy;
  if (policy === null) {
    return stage.facts;
  }
  const checking = policy.executor.from === 'overlay' ? [] : wpPolicyAgents(policy).map((handler) => WP_AGENTS[handler]!.name);
  const agents = Object.values(WP_AGENTS).map((agent) => agent.name);
  return stage.facts.filter((fact) => !agents.includes(fact.label) || checking.includes(fact.label));
}

// The stage's dot on the rail: its first actor's colour, a ring for the user's stage, a dashed ring
// for an optional one.
function wpDot(stage: WorkflowViewPlanningStage, sub: boolean): HTMLElement {
  const first = wpActors(stage)[0]!;
  const shape = stage.optional ? 'wp-optional' : stage.user ? 'wp-ring' : 'wp-fill';
  const dot = el('span', `wp-dot ${shape} wp-a-${first.token}${sub ? ' wp-subdot' : ''}`);
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

type WpLoop = NonNullable<WorkflowViewPlanningStage['loop']>;

// The stage a loop goes back to; undefined when the planning has none of that ID.
const wpLoopTarget = (loop: WpLoop, stages: WorkflowViewPlanningStage[]): WorkflowViewPlanningStage | undefined => stages.find((stage) => stage.id === loop.to);

// The loop's words: back to the stage it returns to, up to the workspace's number of rounds, or
// off where the workspace turns it off or sets no cap (its rounds kept for the detail).
function wpLoopText(loop: WpLoop, stages: WorkflowViewPlanningStage[]): string {
  const target = wpLoopTarget(loop, stages);
  const name = target === undefined ? loop.to : `the ${target.label.charAt(0).toLowerCase()}${target.label.slice(1)}`;
  return !loop.enabled || loop.rounds === null ? `Back to ${name}; off in this workspace` : `Back to ${name}, up to ${loop.rounds} round${loop.rounds === 1 ? '' : 's'}`;
}

// The words of each executor choice of the plan check.
const WP_EXECUTORS: Readonly<Record<string, string>> = {
  claude: 'Claude alone',
  codex: 'Codex alone',
  both: 'Claude and Codex, Claude\'s check leading',
  // The default rule follows codexCheckDue (src/task-check-codex.ts): a Claude Code planner makes
  // Codex due whoever wrote the text; otherwise only a text ChatGPT wrote last is not due.
  default: 'Claude; Codex beside it when SF_TASK_CHECK_CODEX is auto and the ticket\'s planner is Claude Code or the Task\'s text was not last written by ChatGPT (the default rule)',
};

// One policy value with where it comes from: "<value> (Workspace overlay)" for what the overlay
// states, "<value> (inherited from <setting>)" for a setting set in the environment, "<value>
// (inherited from the default)" otherwise, naming the setting left unset. unset: the words of a
// value left to the executor's own default.
function wpPolicyText(item: WorkflowViewPolicyValue, unset: string, words: (value: string) => string = (value) => value): string {
  const value = item.value === null ? unset : words(item.value);
  if (item.from === 'overlay') {
    return `${value} (Workspace overlay)`;
  }
  if (item.from === 'setting') {
    return item.value === null && item.setting !== null ? `${item.setting} decides; its value is not known here` : `${value} (inherited from ${item.setting ?? 'its setting'})`;
  }
  return `${value} (inherited from the default${item.setting === null ? '' : `: ${item.setting} is not set`})`;
}

// The plan check's settings for the selected workspace, each with its value and where it comes from.
function wpPolicyRows(policy: WorkflowViewCheckPolicy): Array<[string, string]> {
  const codexDefault = 'Codex\'s config.toml or its profile decides';
  return [
    ['Automatic checks in this workspace', wpPolicyText(policy.enabled, 'on')],
    ['Automatic checks on this machine', wpPolicyText(policy.automatic, 'on')],
    ['Who checks', wpPolicyText(policy.executor, WP_EXECUTORS.default!, (value) => WP_EXECUTORS[value] ?? value)],
    ...(policy.codex_beside === null ? [] : [['Codex beside Claude', wpPolicyText(policy.codex_beside, 'off')] as [string, string]]),
    ['Claude model', wpPolicyText(policy.claude.model, 'Claude Code\'s default model')],
    ['Claude effort', wpPolicyText(policy.claude.effort, 'high')],
    ['Codex model', wpPolicyText(policy.codex.model, codexDefault)],
    ['Codex effort', wpPolicyText(policy.codex.effort, codexDefault)],
  ];
}

type WpRevisionValue = WorkflowViewRevisionPolicy[keyof WorkflowViewRevisionPolicy];

// One value of the plan revision's policy with its setting's name and where it comes from: "<value>
// (Workspace overlay: planning.plan_revision.<field>)" for what the overlay states, "<value>
// (workspaces.json: <name>)", "<value> (inherited from SF_CODEX_MODEL)" for a setting set in the
// environment, else "<value> (default: <why>)". unset: the words of a value left null.
function wpRevisionText(item: WpRevisionValue, field: string, registry: string, unset: string, why: string): string {
  const value = item.value === null ? unset : typeof item.value === 'boolean' ? (item.value ? 'on' : 'off') : String(item.value);
  if (item.source === 'overlay') {
    return `${value} (Workspace overlay: planning.plan_revision.${field})`;
  }
  if (item.source === 'workspaces.json') {
    return `${value} (workspaces.json: ${registry})`;
  }
  return item.source === 'default' ? `${value} (default: ${why})` : `${value} (inherited from ${item.source})`;
}

// The plan revision's settings for the selected workspace, each with its value, its setting's name
// and where it comes from.
function wpRevisionRows(policy: WorkflowViewRevisionPolicy): Array<[string, string]> {
  const codexDefault = 'Codex\'s config.toml or its profile decides';
  return [
    ['Revision in this workspace', wpRevisionText(policy.enabled, 'enabled', 'plan_revision', 'off', 'no plan_revision in workspaces.json')],
    ['Rounds', wpRevisionText(policy.rounds, 'rounds', 'plan_revision.rounds', 'not set', 'set planning.plan_revision.rounds here or plan_revision.rounds in workspaces.json')],
    ['Who revises', wpRevisionText(policy.executor, 'executor', 'plan_revision', 'codex', 'Codex, the only one')],
    ['Codex model', wpRevisionText(policy.model, 'model', 'plan_revision', codexDefault, 'SF_CODEX_MODEL is not set')],
    ['Codex effort', wpRevisionText(policy.effort, 'effort', 'plan_revision', codexDefault, 'SF_CODEX_EFFORT is not set')],
    ['Start anyway with majors left at the cap', wpRevisionText(policy.force_majors, 'force_majors', 'plan_revision.force_majors', 'off', 'plan_revision.force_majors is not set in workspaces.json')],
  ];
}

// The plan check's choices in a few words for its row: who checks and whether the automatic checks
// run, when the workspace overlay states them; undefined when it states neither.
function wpPolicyFact(policy: WorkflowViewCheckPolicy): string | undefined {
  const words = [
    ...(policy.executor.from === 'overlay' && policy.executor.value !== null ? [WP_EXECUTORS[policy.executor.value] ?? policy.executor.value] : []),
    ...(policy.enabled.from === 'overlay' ? [policy.enabled.value === 'off' ? 'automatic checks off' : 'automatic checks on'] : []),
  ];
  return words.length === 0 ? undefined : words.join(', ');
}

// The stage's detail, open from its name: the plan check's settings for the selected workspace with
// their values and sources (the task_check stage), the settings it reads, each with the code that
// reads it, and what it records, each with the code that writes it.
function wpDetail(stage: WorkflowViewPlanningStage): HTMLElement {
  const detail = el('div', 'wp-detail');
  detail.id = `wp-detail-${stage.id}`;
  detail.hidden = !wp.open.has(stage.id);
  const list = (rows: Array<[string, string]>): HTMLElement => {
    const items = el('dl', 'wf-dl wp-settings');
    for (const [name, code] of rows) {
      items.append(el('dt', '', name), el('dd', '', code));
    }
    return items;
  };
  if (stage.policy !== null) {
    detail.append(el('p', 'muted fs12', `This workspace's plan check${wp.workspace === null ? '' : ` (${wp.workspace})`}: each value and where it comes from.`), list(wpPolicyRows(stage.policy)));
  }
  if (stage.revision_policy !== null) {
    detail.append(el('p', 'muted fs12', `This workspace's plan revision${wp.workspace === null ? '' : ` (${wp.workspace})`}: each value, its setting and where it comes from.`), list(wpRevisionRows(stage.revision_policy)));
  }
  if (stage.settings.length === 0) {
    detail.append(el('p', 'muted fs12', 'It reads no setting.'));
  } else {
    detail.append(el('p', 'muted fs12', 'The settings it reads, by name, and the code that reads them.'), list(stage.settings.map((setting) => [setting.name, `read by ${setting.readers.join(', ')}`])));
  }
  if (stage.records.length > 0) {
    detail.append(el('p', 'muted fs12', 'What it records, and the code that writes it.'), list(stage.records.map((record) => [record.name, `written by ${record.writers.join(', ')}`])));
  }
  return detail;
}

// A stage's name, its ID (behind Show step IDs), its actors' tags and when it runs; the name opens
// and closes the detail.
function wpTitle(stage: WorkflowViewPlanningStage, detail: HTMLElement): HTMLElement {
  const line = el('div', 'wp-title');
  const name = button('wp-name', stage.label, { wpstage: stage.id });
  name.setAttribute('aria-expanded', String(wp.open.has(stage.id)));
  name.setAttribute('aria-controls', detail.id);
  name.setAttribute('title', 'What drives this stage');
  name.addEventListener('click', () => {
    const open = !wp.open.has(stage.id);
    if (open) {
      wp.open.add(stage.id);
    } else {
      wp.open.delete(stage.id);
    }
    name.setAttribute('aria-expanded', String(open));
    detail.hidden = !open;
  });
  const id = el('code', 'wp-id', stage.id);
  id.hidden = !wp.ids;
  line.append(name, id);
  for (const actor of wpActors(stage)) {
    line.append(el('span', `wp-tag wp-a-${actor.token}`, actor.name));
  }
  line.append(el('span', 'wp-when', stage.optional ? `optional · ${stage.when}` : stage.when));
  return line;
}

// The stage's body: what it does, its facts, its loop's label and its detail.
function wpContent(stage: WorkflowViewPlanningStage, stages: WorkflowViewPlanningStage[]): HTMLElement[] {
  const detail = wpDetail(stage);
  const parts: HTMLElement[] = [wpTitle(stage, detail), el('p', 'wp-does', stage.does)];
  const chosen = stage.policy === null ? undefined : wpPolicyFact(stage.policy);
  const shown = chosen === undefined ? wpFacts(stage) : [{ label: 'In this workspace', value: chosen }, ...wpFacts(stage)];
  if (shown.length > 0) {
    const facts = el('div', 'wp-facts');
    for (const fact of shown) {
      const item = el('span', 'wp-fact', `${fact.label} `);
      item.append(el('b', '', fact.value));
      facts.append(item);
    }
    parts.push(facts);
  }
  if (stage.loop !== null) {
    parts.push(el('div', `wp-looplabel wp-a-${wpLoopToken(stage.loop, stages)}`, `↺ ${wpLoopText(stage.loop, stages)}`));
  }
  parts.push(detail);
  return parts;
}

// The actor token of the stage a loop goes back to: its bracket and its label take that colour.
function wpLoopToken(loop: WpLoop, stages: WorkflowViewPlanningStage[]): WpActor['token'] {
  const target = wpLoopTarget(loop, stages);
  return target === undefined ? 'other' : wpActors(target)[0]!.token;
}

// The loop bracket's piece in a top-level row, with the loop's colour: the head where a loop
// returns (the arrowhead into the dot), the tail where it starts, the line through the rows between;
// none outside a loop. A row inside more than one loop takes the first's piece; a loop of a sub-step
// or to one has its label only.
function wpLoopPiece(index: number, rows: WorkflowViewPlanningStage[], stages: WorkflowViewPlanningStage[]): { piece: 'head' | 'tail' | 'through'; token: WpActor['token'] } | null {
  for (const [from, stage] of rows.entries()) {
    const to = stage.loop === null ? -1 : rows.findIndex((row) => row.id === stage.loop!.to);
    if (to < 0 || to >= from || index < to || index > from) {
      continue;
    }
    return { piece: index === to ? 'head' : index === from ? 'tail' : 'through', token: wpLoopToken(stage.loop!, stages) };
  }
  return null;
}

// The Planning band of a workspace: its heading, note and Show step IDs, then the stages on the rail.
function wpBand(planning: WorkflowViewPlanning, workspace: string | null = null): HTMLElement {
  wp.workspace = workspace;
  const band = el('section', 'wp-band');
  band.setAttribute('aria-label', 'Planning');
  const head = el('div', 'wp-head');
  head.append(el('h3', '', 'Planning'), el('span', 'wp-note', planning.note));
  const toggle = el('label', 'wp-toggle');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = wp.ids;
  box.dataset.wf = 'planning-ids';
  box.addEventListener('change', () => {
    wp.ids = box.checked;
    for (const id of band.querySelectorAll<HTMLElement>('.wp-id')) {
      id.hidden = !wp.ids;
    }
  });
  toggle.append(box, document.createTextNode(' Show step IDs'));
  head.append(toggle);
  const rows = planning.stages.filter((stage) => stage.within === null);
  const list = el('ol', 'wp-rail');
  rows.forEach((stage, index) => {
    const row = el('li', 'wp-stage');
    row.dataset.wpstage = stage.id;
    const loop = wpLoopPiece(index, rows, planning.stages);
    if (loop !== null) {
      const bracket = el('span', `wp-loop wp-loop-${loop.piece} wp-a-${loop.token}`);
      bracket.setAttribute('aria-hidden', 'true');
      row.append(bracket);
    }
    row.append(wpDot(stage, false), ...wpContent(stage, planning.stages));
    const subs = planning.stages.filter((sub) => sub.within === stage.id);
    if (subs.length > 0) {
      const inner = el('ol', 'wp-subs');
      for (const sub of subs) {
        const item = el('li', 'wp-sub');
        item.dataset.wpstage = sub.id;
        item.append(wpDot(sub, true), ...wpContent(sub, planning.stages));
        inner.append(item);
      }
      row.append(inner);
    }
    list.append(row);
  });
  band.append(head, list);
  return band;
}

// The Start gate between the planning and the job: a full-width rule with a dark pill.
function wpGate(): HTMLElement {
  const gate = el('div', 'wp-gate');
  gate.setAttribute('role', 'separator');
  gate.setAttribute('aria-label', 'Start: the queue starts the job in its own worktree');
  gate.append(el('span', 'wp-pill', 'Start'), el('span', 'wp-gatenote', 'the queue starts the job in its own worktree'));
  return gate;
}
