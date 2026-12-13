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
// in the stage ('Back to the plan check, up to N rounds', N the workspace's value). Then the Start
// gate: a full-width rule with a dark pill, between the band and the job. Step IDs show only behind
// 'Show step IDs'; no setting is named on the canvas: a stage's name opens its detail, the settings
// it reads with the code that reads them and what it records with the code that writes it. The
// stages are shown in their declared order (the schema keeps a stage's sub-stages right after it).
// Every string of the answer is set as text. A classic
// script, loaded in order with defer, sharing the page's globals with the others. This file has no
// import or export on purpose: the compiler keeps it a script, so its top-level names stay the
// page's globals.
'use strict';

// The band's state while the dashboard is open: whether the step IDs show, and the stages whose
// detail is open.
const wp: { ids: boolean; open: Set<string> } = { ids: false, open: new Set() };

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

// The stage's actors, each once, in the executors' order.
function wpActors(stage: WorkflowViewPlanningStage): WpActor[] {
  const actors = stage.executors.map(wpActor);
  return actors.filter((actor, index) => actors.findIndex((other) => other.name === actor.name) === index);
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
// off where the workspace does not set it.
function wpLoopText(loop: WpLoop, stages: WorkflowViewPlanningStage[]): string {
  const target = wpLoopTarget(loop, stages);
  const name = target === undefined ? loop.to : `the ${target.label.charAt(0).toLowerCase()}${target.label.slice(1)}`;
  return loop.rounds === null ? `Back to ${name}; off in this workspace` : `Back to ${name}, up to ${loop.rounds} round${loop.rounds === 1 ? '' : 's'}`;
}

// The stage's detail, open from its name: the settings it reads, each with the code that reads it,
// and what it records, each with the code that writes it.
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
  if (stage.facts.length > 0) {
    const facts = el('div', 'wp-facts');
    for (const fact of stage.facts) {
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

// The Planning band: its heading, note and Show step IDs, then the stages on the rail.
function wpBand(planning: WorkflowViewPlanning): HTMLElement {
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
