// workflow-planning.js, the dashboard's script right after goals.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-planning.ts into dist/web/: the Workflow page's rail,
// drawn by workflow-view.js for the selection read and for the editor's validated preview alike.
// One vertical rail from the request to the hand-over: the template's planning stages (the
// projection's planning, as the template words them), the Start rule, then the job's steps in their
// effective order. A sequential group is flattened into its steps; a parallel group is one row with
// a card per child side by side, with "Both must pass" or "All must pass" (its classic words only
// when its children are the ones they describe, wpGroupWords): a step's card with its actor's tag and
// when it runs (by the rows' rules), a branch's card (a group inside it) with its own parts inside,
// numbered in their order when they run one after the other. Each row: its plain name
// (the classic names, timings and purposes keyed by node ID in WP_COPY; an unknown or inserted step's
// ID humanized, its condition or "In sequence", "Runs the configured action."), who acts as small
// tags in the actor tokens (wpStepActor: the effective bindings' kinds and handlers, Implement and
// Fix the Implementer's), at most one short settings line (wpLine), a dot in its first actor's
// colour (a ring for the user's own step, a dashed ring for an optional one) and a disabled step
// marked. Every declared route (the job's transitions, a planning stage's loop) is a dashed bracket
// in the left gutter with an arrowhead into the row it goes to, on a lane of its own where spans
// overlap, a compact loop where it starts and ends on one row (on a lane of its own too, beside any
// other loop or bracket at that row); routes with the same rows, direction
// and resolved cap share one bracket. A route's label sits in the row it leaves: "Go to <row>",
// "Back to <row>" or "Repeat <node>" for a node's loop onto itself, with "up to N rounds" ("each"
// when shared) or "no round limit" for an uncapped return. A flattened group's route leaves from its
// last row and enters its first; a card's is its group's row's. A route between two nodes of one
// parallel row draws no bracket: its words ("Go to" or "Back to" the node it goes to, by its
// declared direction) sit in the card it leaves (wpRouteOf). Step IDs show only behind Show step IDs.
// Settings and their sources are in the inspector. A disabled revision loop reads off even when
// the workspace has a cap. Every string of the answer is set as text. A classic script, loaded in order with defer,
// sharing the page's globals with the others. This file has no import or export on purpose: the
// compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

// The rail's state while the dashboard is open: whether the step IDs show and the actor whose rows
// are highlighted (null: none).
const wp: { ids: boolean; actor: WpToken | null } = { ids: false, actor: null };

type WpToken = 'you' | 'chatgpt' | 'claude' | 'codex' | 'impl' | 'factory' | 'other';
// Who acts, as a tag: its words and its actor token's class (wp-a-<token>).
type WpActor = { name: string; token: WpToken };

const WP_YOU: WpActor = { name: 'You', token: 'you' };
const WP_FACTORY: WpActor = { name: 'Factory', token: 'factory' };
const WP_AGENTS: Readonly<Record<string, WpActor>> = {
  chatgpt: { name: 'ChatGPT', token: 'chatgpt' },
  claude: { name: 'Claude', token: 'claude' },
  codex: { name: 'Codex', token: 'codex' },
  implement: { name: 'Implementer', token: 'impl' },
};
// The "Who does what" chips' order.
const WP_ACTOR_ORDER: readonly WpToken[] = ['you', 'chatgpt', 'claude', 'impl', 'codex', 'factory', 'other'];

// The classic words of a node, by its ID: its name, when it runs, what it does and, for a parallel
// group, its join in words and the children (their IDs, in order) those words describe; with other
// children the group's words describe what it holds instead (wpGroupWords). The planning's stages
// keep the template's own words.
type WpCopy = { name: string; when: string; does: string; join?: string; children?: readonly string[] };
const WP_COPY: Readonly<Record<string, WpCopy>> = {
  implement: { name: 'Implement', when: '', does: 'The Implementer writes the change and its tests in the job\'s own worktree.' },
  fix: { name: 'Fix', when: 'when a review or a check found something', does: 'The Implementer fixes what the reviews and checks found.' },
  review_round: { name: 'Reviews', when: '', does: 'Two vendors review the same change at once.', join: 'Both must pass.', children: ['claude_review', 'codex_gate'] },
  claude_review: { name: 'Claude review', when: '', does: 'Spec and the repository\'s standards.' },
  codex_gate: { name: 'Codex gate', when: '', does: 'An independent check by the other vendor.' },
  review_stop: { name: 'Review stop', when: 'only when review is off', does: 'The job waits for you: you read the change yourself and mark it Clean.' },
  clean: { name: 'Clean', when: '', does: 'The change is declared finished, and the preparation of the merge request starts.' },
  simplify: { name: 'Simplify', when: 'when it finds something worth it', does: 'Claude suggests simplifications. Applied ones are reviewed like any change; skipped ones are listed.' },
  mr_prep: { name: 'Tests, end-to-end and the merge request text', when: '', does: 'Three things at once on the finished change.', join: 'All must pass.', children: ['tests', 'e2e', 'mr_text'] },
  tests: { name: 'Tests', when: '', does: 'The workspace\'s test command.' },
  e2e: { name: 'End-to-end', when: '', does: 'Specs of the changed area, where the workspace has them.' },
  dashboard_screenshots: { name: 'Dashboard screenshots', when: 'for changes to the factory\'s dashboard', does: 'Captures the affected dashboard pages in light and dark for the Stream and last review.' },
  mr_text: { name: 'Merge request text', when: '', does: 'Written from the Task and the change.' },
  last_review: { name: 'Last review', when: 'when the workspace has a last review skill', does: 'Claude reviews the finished change once more with the workspace\'s last review skill.' },
  evidence: { name: 'Evidence check', when: '', does: 'Verifies the evidence the Task requires.' },
  commit: { name: 'Commit', when: '', does: 'Prepares the commit.' },
  handover: { name: 'Hand-over', when: 'when due', does: 'Delivers the change to your checkout.' },
};
// In the current template, MR text follows dashboard screenshots outside the parallel checks.
const WP_MR_CHECKS = { name: 'Tests and end-to-end', when: '', does: 'The configured checks run at once on the finished change.', join: 'Both must pass.', children: ['tests', 'e2e'] };
// Planning sub-stages folded into their stage's details instead of a row of their own.
const WP_FOLDED: ReadonlySet<string> = new Set(['points']);

// An ID in words: "my_step" is "My step".
const wpHuman = (id: string): string => {
  const words = id.replace(/[_-]+/g, ' ').trim();
  return words === '' ? id : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

// A model in words: "claude-opus-5-5" is "Opus 5.5" (Sonnet and Haiku alike); any other as it is.
function wpModelName(model: string): string {
  const match = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-\d{8})?$/.exec(model);
  return match === null ? model : `${match[1]!.charAt(0).toUpperCase()}${match[1]!.slice(1)} ${match[2]}.${match[3]}`;
}

// A planning executor as the actor it shows: the user for a human one, the factory for a builtin or
// a command, an agent by its handler (any other agent by its handler's name, untinted).
function wpActor(executor: WorkflowViewPlanningStage['executors'][number]): WpActor {
  if (executor.kind === 'human') {
    return WP_YOU;
  }
  if (executor.kind !== 'agent') {
    return WP_FACTORY;
  }
  return Object.hasOwn(WP_AGENTS, executor.handler) ? WP_AGENTS[executor.handler]! : { name: executor.handler, token: 'other' };
}

// A job step's actor from its effective bindings: the user for a human executor, the factory for a
// builtin or a command, the Implementer for an agent's implement and fix actions, else the agent by
// its executor's handler.
function wpStepActor(step: WorkflowViewStep): WpActor {
  if (step.executor_kind === 'human') {
    return WP_YOU;
  }
  if (step.executor_kind === 'builtin' || step.executor_kind === 'command') {
    return WP_FACTORY;
  }
  if (step.action_handler === 'implement' || step.action_handler === 'fix') {
    return WP_AGENTS.implement!;
  }
  const handler = step.executor_handler ?? step.executor;
  return Object.hasOwn(WP_AGENTS, handler) ? WP_AGENTS[handler]! : { name: handler, token: 'other' };
}

const wpDistinct = (actors: readonly WpActor[]): WpActor[] => actors.filter((actor, index) => actors.findIndex((other) => other.name === actor.name) === index);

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

// A stage's actors, each once: for the plan check, the agents its policy makes check
// (wpPolicyAgents) and then its executors that are no agent; for any other stage its executors.
function wpStageActors(stage: WorkflowViewPlanningStage): WpActor[] {
  const executors = stage.policy === null ? stage.executors
    : [...wpPolicyAgents(stage.policy).map((handler) => ({ kind: 'agent' as const, handler })), ...stage.executors.filter((executor) => executor.kind !== 'agent')];
  return wpDistinct(executors.map(wpActor));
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

// The plan check's settings for the selected workspace, each with its value and where it comes from;
// "Codex beside Claude" only while the default rule decides who checks.
function wpPolicyRows(policy: WorkflowViewCheckPolicy): Array<[string, string]> {
  const codexDefault = 'Codex\'s config.toml or its profile decides';
  return [
    ['Automatic checks in this workspace', wpPolicyText(policy.enabled, 'on')],
    ['Automatic checks on this machine', wpPolicyText(policy.automatic, 'on')],
    ['Who checks', wpPolicyText(policy.executor, WP_EXECUTORS.default!, (value) => WP_EXECUTORS[value] ?? value)],
    ...(policy.codex_beside === null ? [] : [['Codex beside Claude', wpPolicyText(policy.codex_beside, 'off')] as [string, string]]),
    ['Claude model', wpPolicyText(policy.claude.model, 'Claude Code\'s default model', wpModelName)],
    ['Claude effort', wpPolicyText(policy.claude.effort, 'high')],
    ['Codex model', wpPolicyText(policy.codex.model, codexDefault, wpModelName)],
    ['Codex effort', wpPolicyText(policy.codex.effort, codexDefault)],
  ];
}

// A row's settings line: label and value pairs.
type WpLine = Array<[string, string]>;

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

// The plan check's line: the Claude model when Claude checks and when Codex joins (the template's
// Codex fact under the default rule, else the overlay's choice); automatic checks off in its place.
function wpCheckLine(stage: WorkflowViewPlanningStage): WpLine {
  const policy = stage.policy!;
  if (policy.enabled.value === 'off') {
    return [['Automatic checks', 'off in this workspace']];
  }
  const agents = wpPolicyAgents(policy);
  const line: WpLine = [];
  if (agents.includes('claude')) {
    line.push(['Claude', policy.claude.model.value === null ? 'Claude Code default' : wpModelName(policy.claude.model.value)]);
  }
  if (agents.includes('codex')) {
    const fact = stage.facts.find((item) => item.label === 'Codex');
    line.push(['Codex', policy.executor.value === 'codex' || policy.executor.value === 'both' || fact === undefined
      ? (policy.codex.model.value === null ? 'Codex default' : wpModelName(policy.codex.model.value)) : fact.value]);
  }
  return line;
}

// A planning stage's settings line: the plan check's, the queue's "Waits for", none elsewhere.
function wpStageLine(stage: WorkflowViewPlanningStage): WpLine {
  if (stage.policy !== null) {
    return wpCheckLine(stage);
  }
  const waits = stage.id === 'queue' ? stage.facts.find((fact) => fact.label === 'Waits for') : undefined;
  return waits === undefined ? [] : [['Waits for', waits.value]];
}

const wpSetting = (shown: WfShown, name: string): WorkflowViewSetting | undefined => shown.settings.find((setting) => setting.name === name);

// A step's model in words, the step's literal first, else its action's setting, else its executor's
// default; null for a step that is no agent's. An older projection without action_settings binds
// no setting.
function wpStepModel(shown: WfShown, step: WorkflowViewStep): string | null {
  if (step.executor_kind !== 'agent') {
    return null;
  }
  if (step.model !== null) {
    return wpModelName(step.model);
  }
  const bound = (step.action_settings ?? []).find((setting) => setting.field === 'model');
  const value = bound === undefined ? undefined : wpSetting(shown, bound.setting)?.value;
  return typeof value === 'string' ? wpModelName(value) : (step.executor_handler === 'codex' ? 'Codex default' : 'Claude Code default');
}

// A job step's settings line: the Implementer's model on Implement, none elsewhere.
function wpStepLine(shown: WfShown, step: WorkflowViewStep): WpLine {
  const model = step.id === 'implement' ? wpStepModel(shown, step) : null;
  return model === null ? [] : [['Model', model]];
}

// A step's or a card's words: classic by its ID, else its ID humanized and "Runs the configured
// action."; when: its effective condition when an overlay changed the template's (or it has no
// template's), else the classic timing, else its condition or, without one, always: "In sequence"
// for a row (always: what a card says without one, its group's row saying when the group runs).
function wpStepWords(step: WorkflowViewStep, always = 'In sequence'): { name: string; when: string; does: string } {
  const copy = step.origin === 'template' && Object.hasOwn(WP_COPY, step.id) ? WP_COPY[step.id] : undefined;
  const changed = step.origin === 'inserted' || step.when !== step.template_when;
  const when = copy !== undefined && !changed ? copy.when : step.when === null ? always : `when ${step.when}`;
  return { name: copy?.name ?? wpHuman(step.id), when, does: copy?.does ?? 'Runs the configured action.' };
}

// A card of a parallel row: one of its steps, with its words (when by wpStepWords' rules, '' when
// it runs whenever its group does).
interface WpCard {
  key: string;
  step: WorkflowViewStep;
  name: string;
  when: string;
  does: string;
  actor: WpActor;
}

// A part of a parallel row, one per child of the group: a step's card, or a branch (a group inside
// it) with its parts in their order: one after the other for a sequential branch, at once for a
// parallel one.
type WpPart = { card: WpCard } | { branch: WorkflowViewGroup; name: string; parts: WpPart[] };

const wpCardOf = (step: WorkflowViewStep): WpCard => ({ key: step.id, step, ...wpStepWords(step, ''), actor: wpStepActor(step) });
// The cards of parts, in their order.
const wpPartCards = (parts: readonly WpPart[]): WpCard[] => parts.flatMap((part) => ('card' in part ? [part.card] : wpPartCards(part.parts)));

// A sub-step of a planning row.
interface WpSub {
  key: string;
  stage: WorkflowViewPlanningStage;
}

// A row of the rail. key: the selection's key of what the name selects (a planning stage's
// "plan:<id>", a job step's ID; null for a parallel row, whose cards are selected instead); parts:
// a parallel row's children, cards: all its step cards in their order.
interface WpRow {
  key: string | null;
  id: string;
  name: string;
  when: string;
  does: string;
  join: string | null;
  actors: WpActor[];
  shape: 'fill' | 'ring' | 'optional';
  disabled: boolean;
  line: WpLine;
  parts: WpPart[];
  cards: WpCard[];
  subs: WpSub[];
}

// The planning's rows: each top-level stage, its sub-stages (but the folded ones) under it. A row is
// disabled by its own policy: the plan revision's by its revision policy, the plan check's by its
// check policy.
function wpPlanningRows(planning: WorkflowViewPlanning): WpRow[] {
  return planning.stages.filter((stage) => stage.within === null).map((stage): WpRow => ({
    key: `plan:${stage.id}`, id: stage.id, name: stage.label, when: stage.when, does: stage.does, join: null, actors: wpStageActors(stage),
    shape: stage.optional ? 'optional' : stage.user ? 'ring' : 'fill',
    disabled: stage.revision_policy?.enabled.value === false || stage.policy?.enabled.value === 'off', line: wpStageLine(stage), parts: [], cards: [],
    subs: planning.stages.filter((sub) => sub.within === stage.id && !WP_FOLDED.has(sub.id)).map((sub) => ({ key: `plan:${sub.id}`, stage: sub })),
  }));
}

// A node of the flow with its children, in their order.
interface WpTree {
  node: WorkflowViewNode;
  children: WpTree[];
}

// The flow's tree from its nodes (depth-first, each after its group): the first node without a
// parent is the root; null without one.
function wpTree(nodes: readonly WorkflowViewNode[]): WpTree | null {
  const trees = new Map<string, WpTree>();
  let root: WpTree | null = null;
  for (const node of nodes) {
    const tree: WpTree = { node, children: [] };
    if (node.type === 'group') {
      trees.set(node.id, tree);
    }
    if (node.parent === null) {
      root ??= tree;
    } else {
      trees.get(node.parent)?.children.push(tree);
    }
  }
  return root;
}

// A parallel group's parts: a card for each step child, a branch for each group child, its own
// parts in their order.
const wpParts = (tree: WpTree): WpPart[] => tree.children.map((child): WpPart => (child.node.type === 'step' ? { card: wpCardOf(child.node) }
  : { branch: child.node, name: Object.hasOwn(WP_COPY, child.node.id) ? WP_COPY[child.node.id]!.name : wpHuman(child.node.id), parts: wpParts(child) }));

// A parallel group's words: its classic ones when its children are the ones they describe (the
// template's steps of those IDs, in that order); else what it holds: "These run at once: <its
// children's names>.", "Both must pass." for two, "All must pass." otherwise, and its ID humanized
// for its name (a classic name may list or count children it no longer has).
function wpGroupWords(group: WorkflowViewGroup, tree: WpTree, parts: readonly WpPart[]): { name: string; when: string; does: string; join: string } {
  const children = tree.children.map((child) => child.node);
  const copy = group.id === 'mr_prep' && children.length === WP_MR_CHECKS.children.length ? WP_MR_CHECKS
    : Object.hasOwn(WP_COPY, group.id) ? WP_COPY[group.id] : undefined;
  const fits = copy?.children !== undefined && copy.children.length === children.length
    && children.every((child, index) => child.type === 'step' && child.origin === 'template' && child.id === copy.children![index]);
  if (copy !== undefined && fits) {
    return { name: copy.name, when: copy.when, does: copy.does, join: copy.join ?? 'All must pass.' };
  }
  const names = parts.map((part) => ('card' in part ? part.card.name : part.name));
  const list = names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  return {
    name: wpHuman(group.id), when: '', does: names.length === 0 ? 'Nothing runs here.' : `These run at once: ${list}.`,
    join: parts.length === 2 ? 'Both must pass.' : 'All must pass.',
  };
}

// The rows a node's routes enter and leave by: its first and last row.
type WpAnchor = { enter: number; leave: number };

// The job's rows in the flow's order, and each node's anchor: a step its row; a sequential group
// flattened, from its first row to its last; a parallel group one row of cards, its every node
// anchored on it.
function wpJobRows(shown: WfShown): { rows: WpRow[]; anchors: Map<string, WpAnchor> } {
  const rows: WpRow[] = [];
  const anchors = new Map<string, WpAnchor>();
  const visit = (tree: WpTree): void => {
    const node = tree.node;
    if (node.type === 'step') {
      const words = wpStepWords(node);
      const actor = wpStepActor(node);
      anchors.set(node.id, { enter: rows.length, leave: rows.length });
      rows.push({
        key: node.id, id: node.id, ...words, join: null, actors: [actor], shape: node.optional ? 'optional' : actor.token === 'you' ? 'ring' : 'fill',
        disabled: !node.enabled, line: wpStepLine(shown, node), parts: [], cards: [], subs: [],
      });
      return;
    }
    if (node.kind === 'parallel') {
      const parts = wpParts(tree);
      const cards = wpPartCards(parts);
      const steps = cards.map((card) => card.step);
      const words = wpGroupWords(node, tree, parts);
      const at = { enter: rows.length, leave: rows.length };
      const mark = (inner: WpTree): void => {
        anchors.set(inner.node.id, at);
        inner.children.forEach(mark);
      };
      mark(tree);
      rows.push({
        key: null, id: node.id, ...words, actors: wpDistinct(cards.map((card) => card.actor)),
        shape: steps.length > 0 && steps.every((step) => step.optional) ? 'optional' : 'fill', disabled: steps.length > 0 && steps.every((step) => !step.enabled), line: [], parts, cards, subs: [],
      });
      return;
    }
    const first = rows.length;
    tree.children.forEach(visit);
    if (rows.length > first) {
      anchors.set(node.id, { enter: first, leave: rows.length - 1 });
    }
  };
  const root = wpTree(shown.nodes);
  if (root !== null) {
    visit(root);
  }
  return { rows, anchors };
}

// A route drawn: the rows it leaves and enters (equal for a loop on one row), its words, the actor
// token of the row it enters, the routes it draws (their IDs) and its lane in the gutter.
interface WpBracket {
  from: number;
  to: number;
  label: string;
  token: WpToken;
  ids: string[];
  lane: number;
}

// A route's words: "Go to" forward, "Back to" for a return, "Repeat" for a node's loop onto itself;
// then its cap: "up to N rounds" ("each" for a cap several routes share), "no round limit" for an
// uncapped return or loop, nothing for an uncapped forward route.
type WpRouteKind = 'go' | 'back' | 'repeat';
function wpRouteText(kind: WpRouteKind, target: string, cap: number | null, shared: boolean): string {
  const head = `${kind === 'go' ? 'Go to' : kind === 'back' ? 'Back to' : 'Repeat'} ${target}`;
  if (cap !== null) {
    return `${head}, up to ${cap} round${cap === 1 ? '' : 's'}${shared ? ' each' : ''}`;
  }
  return kind === 'go' ? head : `${head}, no round limit`;
}

// A node's name on the page: a step's words; a group's row's name where it has a row of its own (a
// parallel group, wpGroupWords), else its classic name or its ID humanized.
function wpNodeName(shown: WfShown, id: string, rows: readonly WpRow[] = []): string {
  const node = shown.nodes.find((item) => item.id === id);
  if (node?.type === 'step') {
    return wpStepWords(node).name;
  }
  const row = rows.find((item) => item.key === null && item.id === id);
  return row?.name ?? (Object.hasOwn(WP_COPY, id) ? WP_COPY[id]!.name : wpHuman(id));
}

// A transition placed: the row it leaves and the row it enters, and its words. A node's loop onto
// itself repeats that node; a route between two nodes of one row (a parallel group's: both share its
// row) is inner, its words following the declared direction and naming the node it goes to; any
// other goes by the rows, naming the row it enters. undefined when a node has no row.
function wpRouteOf(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>, edge: WorkflowViewTransition, shared = false):
  { from: number; to: number; inner: boolean; label: string } | undefined {
  const from = anchors.get(edge.from)?.leave;
  const to = anchors.get(edge.to)?.enter;
  if (from === undefined || to === undefined) {
    return undefined;
  }
  if (edge.from === edge.to) {
    return { from, to, inner: false, label: wpRouteText('repeat', wpNodeName(shown, edge.to, rows), edge.resolved_cap, shared) };
  }
  if (from === to) {
    return { from, to, inner: true, label: wpRouteText(edge.direction === 'backward' ? 'back' : 'go', wpNodeName(shown, edge.to, rows), edge.resolved_cap, shared) };
  }
  return { from, to, inner: false, label: wpRouteText(to < from ? 'back' : 'go', rows[to]!.name, edge.resolved_cap, shared) };
}

// A route inside a row: its words beside the node it leaves, the routes it stands for, whether it
// goes forward, and the token of the node it goes to.
type WpInner = { ids: string[]; label: string; forward: boolean; token: WpToken };

// Lanes for the brackets: the shortest span nearest the rail (a loop on one row first), each on the
// innermost lane no other bracket of an overlapping span holds, so two loops on one row, or a loop
// and a bracket through its row, never draw on each other.
function wpLanes(brackets: WpBracket[]): number {
  const spans = [...brackets]
    .sort((a, b) => Math.abs(a.from - a.to) - Math.abs(b.from - b.to) || Math.min(a.from, a.to) - Math.min(b.from, b.to));
  const placed: WpBracket[] = [];
  for (const bracket of spans) {
    const low = Math.min(bracket.from, bracket.to);
    const high = Math.max(bracket.from, bracket.to);
    let lane = 0;
    while (placed.some((other) => other.lane === lane && Math.min(other.from, other.to) <= high && Math.max(other.from, other.to) >= low)) {
      lane += 1;
    }
    bracket.lane = lane;
    placed.push(bracket);
  }
  return placed.length === 0 ? 0 : Math.max(...placed.map((bracket) => bracket.lane)) + 1;
}

// The job's routes: each transition a bracket from its source's leaving row to its destination's
// entering row, those with the same rows, direction and resolved cap (and, for a loop, the same node)
// sharing one; a route inside a row (wpRouteOf) no bracket but its words beside the node it leaves,
// by that node's ID, shared alike. A route whose node has no row (an empty group) is not drawn.
function wpJobRoutes(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>): { brackets: WpBracket[]; inner: Map<string, WpInner[]> } {
  const shared = new Map<string, { edge: WorkflowViewTransition; ids: string[]; inner: boolean }>();
  for (const edge of shown.transitions) {
    const route = wpRouteOf(shown, rows, anchors, edge);
    if (route === undefined) {
      continue;
    }
    const key = route.inner ? `inner|${edge.from}|${edge.to}|${edge.direction}|${edge.resolved_cap ?? ''}`
      : `${route.from}|${route.to}|${edge.direction}|${edge.resolved_cap ?? ''}|${edge.from === edge.to ? edge.to : ''}`;
    const entry = shared.get(key) ?? { edge, ids: [], inner: route.inner };
    entry.ids.push(edge.id);
    shared.set(key, entry);
  }
  const brackets: WpBracket[] = [];
  const inner = new Map<string, WpInner[]>();
  for (const { edge, ids, inner: within } of shared.values()) {
    const route = wpRouteOf(shown, rows, anchors, edge, ids.length > 1)!;
    if (within) {
      const target = shown.nodes.find((node) => node.id === edge.to);
      const token = target?.type === 'step' ? wpStepActor(target).token : 'other';
      inner.set(edge.from, [...(inner.get(edge.from) ?? []), { ids, label: route.label, forward: edge.direction !== 'backward', token }]);
    } else {
      brackets.push({ from: route.from, to: route.to, ids, label: route.label, token: rows[route.to]!.actors[0]?.token ?? 'other', lane: 0 });
    }
  }
  return { brackets, inner };
}

// The planning's brackets: each stage's loop back to the stage it names, up to the workspace's
// rounds ("off in this workspace" without them).
function wpPlanningBrackets(planning: WorkflowViewPlanning, rows: readonly WpRow[]): WpBracket[] {
  const at = (id: string): number => rows.findIndex((row) => row.id === id || row.subs.some((sub) => sub.stage.id === id));
  return planning.stages.flatMap((stage): WpBracket[] => {
    const from = at(stage.id);
    const to = stage.loop === null ? -1 : at(stage.loop.to);
    if (stage.loop === null || from < 0 || to < 0) {
      return [];
    }
    const label = !stage.loop.enabled || stage.loop.rounds === null ? `Back to ${rows[to]!.name}; off in this workspace` : wpRouteText(to < from ? 'back' : 'go', rows[to]!.name, stage.loop.rounds, false);
    return [{ from, to, label, token: rows[to]!.actors[0]?.token ?? 'other', ids: [stage.id], lane: 0 }];
  });
}

// The dot on the rail: its first actor's colour, a ring for the user's step, a dashed ring for an
// optional one.
function wpDot(actors: readonly WpActor[], shape: WpRow['shape'], sub: boolean): HTMLElement {
  const dot = el('span', `wp-dot wp-${shape} wp-a-${actors[0]?.token ?? 'other'}${sub ? ' wp-subdot' : ''}`);
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

// A step's name as the button that selects it.
function wpPick(key: string, name: string, className: string, onSelect: (key: string) => void): HTMLButtonElement {
  const pick = button(className, name, { wfstep: key });
  pick.setAttribute('aria-pressed', 'false');
  pick.addEventListener('click', () => onSelect(key));
  return pick;
}

// An ID, shown only behind Show step IDs.
function wpId(id: string): HTMLElement {
  const code = el('code', 'wp-id', id);
  code.hidden = !wp.ids;
  return code;
}

// The tokens of the actors, for the highlight.
const wpTokens = (actors: readonly WpActor[]): string => actors.map((actor) => actor.token).join(' ');

// The settings line: "<label> <b>value</b>" for each pair.
function wpLineOf(line: WpLine): HTMLElement {
  const facts = el('div', 'wp-facts');
  for (const [label, value] of line) {
    const item = el('span', 'wp-fact', `${label} `);
    item.append(el('b', '', value));
    facts.append(item);
  }
  return facts;
}

// The bracket pieces of a row: for each bracket through it, where it leaves (with its line toward the
// other end), enters (with the arrowhead into the dot), runs through, or loops on the row itself.
function wpPieces(index: number, brackets: readonly WpBracket[]): HTMLElement[] {
  return brackets.flatMap((bracket): HTMLElement[] => {
    const low = Math.min(bracket.from, bracket.to);
    const high = Math.max(bracket.from, bracket.to);
    if (index < low || index > high) {
      return [];
    }
    let piece: string;
    if (bracket.from === bracket.to) {
      piece = 'self';
    } else if (index === bracket.from) {
      piece = `out ${bracket.to > index ? 'wp-down' : 'wp-up'}`;
    } else if (index === bracket.to) {
      piece = `in ${bracket.from > index ? 'wp-down' : 'wp-up'}`;
    } else {
      piece = 'through';
    }
    const node = el('span', `wp-br wp-br-${piece} wp-a-${bracket.token}`);
    node.style.setProperty('--lane', String(bracket.lane));
    node.dataset.wfroute = bracket.ids.join(' ');
    node.setAttribute('aria-hidden', 'true');
    return [node];
  });
}

// The routes inside a row, by the ID of the node each leaves (wpJobRoutes).
type WpInnerMap = ReadonlyMap<string, readonly WpInner[]>;

// The words of the routes inside a row that leave a node, beside it.
const wpInnerLabels = (id: string, inner: WpInnerMap): HTMLElement[] => (inner.get(id) ?? []).map((route) => {
  const label = el('div', `wp-looplabel wp-inner wp-a-${route.token}`, `${route.forward ? '→' : '↺'} ${route.label}`);
  label.dataset.wfroute = route.ids.join(' ');
  return label;
});

// A card's head and purpose: its name (selecting its step), its ID, its actor's tag, off when
// disabled, when it runs; what it does; the words of the routes inside the row that leave it.
function wpCardBody(card: WpCard, onSelect: (key: string) => void, inner: WpInnerMap): HTMLElement[] {
  const head = el('div', 'wp-cardhead');
  head.append(wpPick(card.key, card.name, 'wp-cardname', onSelect), wpId(card.step.id), el('span', `wp-tag wp-a-${card.actor.token}`, card.actor.name));
  if (!card.step.enabled) {
    head.append(el('span', 'wp-offtag', 'off'));
  }
  if (card.when !== '') {
    head.append(el('span', 'wp-when', card.when));
  }
  return [head, el('p', 'wp-carddoes', card.does), ...wpInnerLabels(card.step.id, inner)];
}

// A part of a parallel row as a card: a step's card in its actor's colour; a branch's card with its
// name and how its parts run ("one after the other" for a sequential branch, numbered in their
// order; "at once" for a parallel one), each part inside it in turn, then the words of the routes
// inside the row that leave the branch.
function wpPartBox(part: WpPart, onSelect: (key: string) => void, inner: WpInnerMap): HTMLElement {
  if ('card' in part) {
    const box = el('div', `wp-card wp-a-${part.card.actor.token}${part.card.step.enabled ? '' : ' wp-off'}`);
    box.dataset.actors = part.card.actor.token;
    box.append(...wpCardBody(part.card, onSelect, inner));
    return box;
  }
  const actors = wpDistinct(wpPartCards(part.parts).map((card) => card.actor));
  const sequence = part.branch.kind === 'sequential';
  const box = el('div', `wp-card wp-branch wp-a-${actors[0]?.token ?? 'other'}`);
  box.dataset.wfbranch = part.branch.id;
  box.dataset.actors = wpTokens(actors);
  const head = el('div', 'wp-cardhead');
  head.append(el('span', 'wp-cardname wp-group', part.name), wpId(part.branch.id), el('span', 'wp-when', sequence ? 'one after the other' : 'at once'));
  const list = el(sequence ? 'ol' : 'ul', 'wp-branchparts');
  for (const child of part.parts) {
    const entry = el('li', 'wp-branchpart');
    if ('card' in child) {
      entry.dataset.actors = child.card.actor.token;
      entry.classList.toggle('wp-off', !child.card.step.enabled);
      entry.append(...wpCardBody(child.card, onSelect, inner));
    } else {
      entry.append(wpPartBox(child, onSelect, inner));
    }
    list.append(entry);
  }
  box.append(head, list, ...wpInnerLabels(part.branch.id, inner));
  return box;
}

// A row on the rail: its brackets' pieces, its dot, its name (selecting it, or a heading for a
// parallel row), its ID, its actors' tags and when it runs; what it does, its settings line, its
// cards with their join, the labels of the routes it leaves (a parallel row's own routes to its
// nodes too) and its sub-steps, each with its actors' tags. The highlight of an actor ("Who does
// what", data-actors) never dims a row that holds one of its sub-steps: such a row's own dot, title,
// purpose and settings line dim on their own, and each sub-step by its own actors.
function wpRowOf(row: WpRow, index: number, brackets: readonly WpBracket[], inner: WpInnerMap, onSelect: (key: string) => void): HTMLElement {
  const item = el('li', `wp-stage${row.disabled ? ' wp-off' : ''}`);
  item.dataset.wfrow = row.id;
  item.dataset.actors = wpTokens(wpDistinct([...row.actors, ...row.subs.flatMap((sub) => wpStageActors(sub.stage))]));
  const own = (node: HTMLElement): HTMLElement => {
    if (row.subs.length > 0) {
      node.dataset.actors = wpTokens(row.actors);
    }
    return node;
  };
  item.append(...wpPieces(index, brackets), own(wpDot(row.actors, row.shape, false)));
  const title = own(el('div', 'wp-title'));
  title.append(row.key === null ? el('span', 'wp-name wp-group', row.name) : wpPick(row.key, row.name, 'wp-name', onSelect), wpId(row.id));
  for (const actor of row.actors) {
    title.append(el('span', `wp-tag wp-a-${actor.token}`, actor.name));
  }
  if (row.disabled) {
    title.append(el('span', 'wp-offtag', 'off in this workspace'));
  }
  if (row.when !== '') {
    title.append(el('span', 'wp-when', row.when));
  }
  item.append(title, own(el('p', 'wp-does', row.join === null ? row.does : `${row.does} ${row.join}`)));
  if (row.line.length > 0) {
    item.append(own(wpLineOf(row.line)));
  }
  if (row.parts.length > 0) {
    const cards = el('div', 'wp-cards');
    cards.append(...row.parts.map((part) => wpPartBox(part, onSelect, inner)));
    item.append(cards);
  }
  // A parallel row's own routes inside it: from the group to one of its own nodes.
  if (row.key === null) {
    item.append(...wpInnerLabels(row.id, inner));
  }
  for (const bracket of brackets.filter((entry) => entry.from === index)) {
    const label = el('div', `wp-looplabel wp-a-${bracket.token}`, `${bracket.to > bracket.from ? '→' : '↺'} ${bracket.label}`);
    label.dataset.wfroute = bracket.ids.join(' ');
    item.append(label);
  }
  if (row.subs.length > 0) {
    const subs = el('ol', 'wp-subs');
    for (const { key, stage } of row.subs) {
      const sub = el('li', 'wp-sub');
      sub.dataset.wfrow = stage.id;
      const actors = wpStageActors(stage);
      sub.dataset.actors = wpTokens(actors);
      const head = el('div', 'wp-title');
      head.append(wpPick(key, stage.label, 'wp-name', onSelect), wpId(stage.id));
      for (const actor of actors) {
        head.append(el('span', `wp-tag wp-a-${actor.token}`, actor.name));
      }
      head.append(el('span', 'wp-when', stage.when));
      sub.append(wpDot(actors, stage.optional ? 'optional' : stage.user ? 'ring' : 'fill', true), head, el('p', 'wp-does', stage.does));
      subs.append(sub);
    }
    item.append(subs);
  }
  return item;
}

// A band of the rail: its heading and note, then its rows with their brackets and the routes inside
// them, the gutter as wide as its lanes need.
function wpBand(label: string, note: string, rows: readonly WpRow[], brackets: WpBracket[], onSelect: (key: string) => void, inner: WpInnerMap = new Map()): HTMLElement {
  const band = el('section', 'wp-band');
  band.setAttribute('aria-label', label);
  const head = el('div', 'wp-head');
  head.append(el('h3', '', label), el('span', 'wp-note', note));
  band.style.setProperty('--lanes', String(wpLanes(brackets)));
  const list = el('ol', 'wp-rail');
  rows.forEach((row, index) => list.append(wpRowOf(row, index, brackets, inner, onSelect)));
  band.append(head, list);
  return band;
}

// The Start rule between the planning and the job: a full-width rule with a dark pill.
function wpGate(): HTMLElement {
  const gate = el('div', 'wp-gate');
  gate.setAttribute('role', 'separator');
  gate.setAttribute('aria-label', 'Start: the queue starts the job in its own worktree');
  gate.append(el('span', 'wp-pill', 'Start'), el('span', 'wp-gatenote', 'the queue starts the job in its own worktree'));
  return gate;
}

// The whole rail of a workflow: the Planning band and the Start rule when it has planning, then the
// job; onSelect gets the key of the step whose name is clicked.
function wpRail(shown: WfShown, onSelect: (key: string) => void): HTMLElement {
  const rail = el('div', 'wp-railcard');
  rail.setAttribute('aria-label', 'How a ticket reaches main');
  if (shown.planning !== null) {
    const rows = wpPlanningRows(shown.planning);
    rail.append(wpBand('Planning', shown.planning.note, rows, wpPlanningBrackets(shown.planning, rows), onSelect), wpGate());
  }
  const { rows, anchors } = wpJobRows(shown);
  const { brackets, inner } = wpJobRoutes(shown, rows, anchors);
  rail.append(wpBand('The job', 'after Start, on a branch of its own', rows, brackets, onSelect, inner));
  return rail;
}

// The actors of a workflow's rows, in WP_ACTOR_ORDER, for the "Who does what" chips.
function wpActorsOf(shown: WfShown): WpActor[] {
  const rows = [...(shown.planning === null ? [] : wpPlanningRows(shown.planning)), ...wpJobRows(shown).rows];
  const actors = wpDistinct(rows.flatMap((row) => [...row.actors, ...row.cards.map((card) => card.actor), ...row.subs.flatMap((sub) => wpStageActors(sub.stage))]));
  return actors.sort((a, b) => WP_ACTOR_ORDER.indexOf(a.token) - WP_ACTOR_ORDER.indexOf(b.token));
}
