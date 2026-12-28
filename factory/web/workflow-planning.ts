// workflow-planning.js, the Workflow rail from planning through archive.
// Sequential groups are flattened into their children’s rows. A parallel group occupies one row.
'use strict';

const wp: { ids: boolean; actor: WpToken | null } = { ids: false, actor: null };

type WpToken = 'you' | 'chatgpt' | 'claude' | 'codex' | 'impl' | 'factory' | 'other';
type WpActor = { name: string; token: WpToken };

const WP_YOU: WpActor = { name: 'You', token: 'you' };
const WP_FACTORY: WpActor = { name: 'Factory', token: 'factory' };
const WP_AGENTS: Readonly<Record<string, WpActor>> = {
  chatgpt: { name: 'ChatGPT', token: 'chatgpt' },
  claude: { name: 'Claude', token: 'claude' },
  codex: { name: 'Codex', token: 'codex' },
  implement: { name: 'Implementer', token: 'impl' },
};
const WP_ACTOR_ORDER: readonly WpToken[] = ['you', 'chatgpt', 'claude', 'impl', 'codex', 'factory', 'other'];

// Stop copy can name answers that are absent from the projected command edges.
type WpCopy = { name: string; when: string; does: string; join?: string; children?: readonly string[]; stops?: string; answers?: readonly ('retry' | 'say')[] };
const WP_COPY: Readonly<Record<string, WpCopy>> = {
  implement: { name: 'Implement', when: '', does: 'The Implementer writes the change and its tests in the job\'s own worktree.', stops: 'Stops for you only when the Implementer asks you something.' },
  fix: { name: 'Fix', when: 'when a review or a check found something', does: 'When a review or a check finds something, the Implementer fixes it in a new round. Then the reviews run again.' },
  review_round: {
    name: 'Reviews', when: '', does: 'Two vendors review the same change at once.', join: 'Both must pass.', children: ['claude_review', 'codex_gate'],
    stops: 'Stops for you only when the reviews cannot settle.',
  },
  claude_review: { name: 'Claude review', when: '', does: 'Spec and the repository\'s standards.' },
  codex_gate: { name: 'Codex gate', when: '', does: 'An independent check by the other vendor.' },
  review_stop: { name: 'Review stop', when: 'only when review is off', does: 'The job waits for you: you read the change yourself and mark it Clean.' },
  clean: { name: 'Clean', when: '', does: 'The change is declared finished, and the preparation of the merge request starts.' },
  simplify: {
    name: 'Simplify', when: 'when it finds something worth it', does: 'Claude suggests simplifications. Applied ones are reviewed like any change; skipped ones are listed.',
    stops: 'Stops for you with its suggestions.',
  },
  mr_prep: {
    name: 'Tests, end-to-end and the merge request text', when: '', does: 'Three things at once on the finished change.', join: 'All must pass.', children: ['tests', 'e2e', 'mr_text'],
    stops: 'Stops for you when a failure is left after those rounds, or a check cannot run.',
  },
  tests: { name: 'Tests', when: '', does: 'The workspace\'s test command.' },
  e2e: { name: 'End-to-end', when: '', does: 'Specs of the changed area, where the workspace has them.' },
  dashboard_screenshots: { name: 'Dashboard screenshots', when: 'for changes to the factory\'s dashboard', does: 'Captures the affected dashboard pages in light and dark for the Stream and last review.' },
  mr_text: { name: 'Merge request text', when: '', does: 'Written from the Task and the change.' },
  last_review: { name: 'Last review', when: 'when it has a skill', does: 'Claude reviews the finished change once more by the skills set for it.' },
  evidence: {
    name: 'Evidence check', when: '', does: 'Before the commit, each required check needs readable proof of a pass on this change or of a failure you explicitly accepted.',
    stops: 'Stops for you when a required check is unmet or has no readable proof.', answers: ['retry', 'say'],
  },
  design_review: { name: 'Design review', when: 'when the Task claims a design principle to judge', does: 'A fresh Claude session judges the change against the design principles its Task claims.' },
  last_review_triage: {
    name: 'Last review triage', when: 'when the last review left comments', does: 'The comments to fix are chosen, by you or, where the workspace allows it, by the arbiter. One Fix and a fresh last review follow.',
  },
  commit: { name: 'Commit', when: '', does: 'Prepares the commit.' },
  handover: { name: 'Hand-over', when: 'when due', does: 'Delivers the change to your checkout.' },
};
const WP_MR_CHECKS = { name: 'Tests and end-to-end', when: '', does: 'The configured checks run at once on the finished change.', join: 'Both must pass.', children: ['tests', 'e2e'] };
// Show these sub-stages in their parent’s details instead of on the rail.
const WP_FOLDED: ReadonlySet<string> = new Set(['points']);

const wpHuman = (id: string): string => {
  const words = id.replace(/[_-]+/g, ' ').trim();
  return words === '' ? id : `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

function wpModelName(model: string): string {
  const match = /^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-\d{8})?(\[[^\]]+\])?$/.exec(model);
  return match === null ? model : `${match[1]!.charAt(0).toUpperCase()}${match[1]!.slice(1)} ${match[2]}.${match[3]}${match[4] === undefined ? '' : ` ${match[4]}`}`;
}

type WpCodexDefaults = NonNullable<WorkflowViewPayload['codex_defaults']>;
const WP_NO_CODEX: WpCodexDefaults = { model: { value: null, profile: null }, effort: { value: null, profile: null } };

type WpField = 'model' | 'effort';
const wpFieldWords = (field: WpField, value: string): string => (field === 'model' ? wpModelName(value) : value);
const wpAgentDefault = (codex: boolean): string => (codex ? 'Codex default' : 'Claude Code default');

function wpUnsetText(codex: boolean, field: WpField, setting: string | null): string {
  const { value, profile } = codex ? wf.codex[field] : WP_NO_CODEX[field];
  const from = [
    ...(value === null ? [] : [`Codex's config.toml${profile === null ? '' : `, profile ${profile}`}`]),
    ...(setting === null ? [] : [`${setting} is not set`]),
  ];
  return `${value === null ? wpAgentDefault(codex) : wpFieldWords(field, value)}${from.length === 0 ? '' : ` (${from.join('; ')})`}`;
}

function wpActor(executor: WorkflowViewPlanningStage['executors'][number]): WpActor {
  if (executor.kind === 'human') {
    return WP_YOU;
  }
  if (executor.kind !== 'agent') {
    return WP_FACTORY;
  }
  return Object.hasOwn(WP_AGENTS, executor.handler) ? WP_AGENTS[executor.handler]! : { name: executor.handler, token: 'other' };
}

function wpStepActor(step: WorkflowViewStep): WpActor {
  if (step.executor_kind === 'human' || step.question != null) {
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

// Under the default rule, list Codex even if its setting is unknown. Claude leads in a pair.
function wpPolicyAgents(policy: WorkflowViewCheckPolicy): string[] {
  const executor = policy.executor.value;
  if (executor === 'claude' || executor === 'codex') {
    return [executor];
  }
  return executor === 'both' || policy.codex_beside?.value !== 'off' ? ['claude', 'codex'] : ['claude'];
}

function wpStageActors(stage: WorkflowViewPlanningStage): WpActor[] {
  const executors = stage.policy === null ? stage.executors
    : [...wpPolicyAgents(stage.policy).map((handler) => ({ kind: 'agent' as const, handler })), ...stage.executors.filter((executor) => executor.kind !== 'agent')];
  return wpDistinct(executors.map(wpActor));
}

// When a setting is clicked, at is its YAML path.
type WpSelect = (key: string, at?: string) => void;

// A template can give the group of the job's steps the ID of the plan check. A reader before Implement
// there reads no plan.
const wpReadsPlan = (step: WorkflowViewStep): boolean => step.parent === 'task_check' && step.before_implement !== true;
const wpSteps = (shown: WfShown): WorkflowViewStep[] => [...shown.planning?.steps ?? [], ...shown.nodes.filter((node) => node.type === 'step')];

// A step of the workspace's own may have the ID of a step that the page describes.
const wpOwnStep = (step: WorkflowViewStep): boolean => step.action_handler === 'skill' || step.action_handler === 'run' || step.question != null;

// Whether the workflow has the workspace's own steps alone. Such a workflow makes no change, so its
// steps read the repository. Keep this in sync with ownSequence in src/workflow-graph.ts.
const wpOwnAlone = (shown: WfShown): boolean => shown.nodes.every((node) => (node.type === 'group' ? node.kind === 'sequential' : wpOwnStep(node)));

// Use the effective condition when an override changes the template’s timing.
function wpStepWords(step: WorkflowViewStep, always = 'In sequence', shown?: WfShown): { name: string; when: string; does: string } {
  const own = wpOwnStep(step);
  const copy = step.origin === 'template' && !own && Object.hasOwn(WP_COPY, step.id) ? WP_COPY[step.id] : undefined;
  const changed = step.origin === 'inserted' || step.when !== step.template_when;
  const after = shown !== undefined && own ? wpBefore(shown, step) : null;
  const when = wpReadsPlan(step) ? 'beside the plan check' : step.before_implement === true ? 'before the Implementer begins' : copy !== undefined && !changed ? copy.when : step.when !== null ? `when ${step.when}` : after === null ? always : `once, right after ${after}`;
  return { name: copy?.name ?? wpHuman(step.id), when, does: copy?.does ?? wpOwnDoes(step, shown !== undefined && wpOwnAlone(shown)) ?? 'Runs the configured action.' };
}

// Return null outside a sequential group or for its first child.
function wpBefore(shown: WfShown, step: WorkflowViewStep): string | null {
  const group = shown.nodes.find((node) => node.id === step.parent);
  const beside = shown.nodes.filter((node) => node.parent === step.parent);
  const before = beside[beside.findIndex((node) => node.id === step.id) - 1];
  return group?.type !== 'group' || group.kind !== 'sequential' || before === undefined ? null : wpNodeName(shown, before.id);
}

function wpOwnDoes(step: WorkflowViewStep, ownAlone: boolean): string | null {
  const { action_handler: handler, skills, findings } = step;
  if (handler === 'run') {
    return 'The factory runs this step\'s command. Exit code 0 is a pass.';
  }
  if (step.question != null) {
    return `The job stops and asks you: “${step.question}” Yes is a pass, No is a fail.`;
  }
  if (handler !== 'skill' || skills.length === 0) {
    return null;
  }
  const plan = wpReadsPlan(step);
  const before = step.before_implement === true;
  const then = findings === 'fix' ? (plan ? ' A blocker or a major that it finds holds the start.' : ' What it asks to change goes to a fix before the reviews.')
    : findings === 'comments' ? (before ? ' Its summary and comments go to the Implementer with the first prompt.' : ` Its comments stay on the ${plan ? 'ticket' : 'job'}'s page.`)
    : findings === 'fail' ? ` A comment asking for a change ${before ? 'stops the job before the first change' : 'fails the step'}.` : '';
  const what = plan ? 'plan' : before ? 'Task and the code' : ownAlone ? 'repository' : 'change';
  return `${step.executor_handler === 'codex' ? 'Codex' : 'Claude'} reads the ${what} by the skill${skills.length === 1 ? '' : 's'} ${wpNames(skills)}.${then}`;
}

interface WpCard {
  key: string;
  step: WorkflowViewStep;
  name: string;
  when: string;
  does: string;
  actor: WpActor;
  line: WpLine;
}

type WpPart = { card: WpCard } | { branch: WorkflowViewGroup; name: string; parts: WpPart[] };

const wpCardOf = (shown: WfShown, step: WorkflowViewStep): WpCard => ({ key: step.id, step, ...wpStepWords(step, '', shown), actor: wpStepActor(step), line: wpStepLine(shown, step) });
const wpPartCards = (parts: readonly WpPart[]): WpCard[] => parts.flatMap((part) => ('card' in part ? [part.card] : wpPartCards(part.parts)));

type WpSub = { key: string; stage: WorkflowViewPlanningStage } | { key: string; step: WorkflowViewStep; line: WpLine };
const wpSubActors = (sub: WpSub): WpActor[] => ('stage' in sub ? wpStageActors(sub.stage) : [wpStepActor(sub.step)]);

// A parallel row selects through its cards and has no key.
// An add row has no workflow node. Its add field is the place that its button adds a step at.
interface WpRow {
  add?: WorkflowViewPlace;
  key: string | null;
  id: string;
  name: string;
  when: string;
  does: string;
  join: string | null;
  actors: WpActor[];
  shape: 'fill' | 'ring' | 'optional';
  disabled: boolean;
  off?: string;
  line: WpLine;
  parts: WpPart[];
  cards: WpCard[];
  subs: WpSub[];
}

function wpPlanningRows(shown: WfShown): WpRow[] {
  const stages = shown.planning?.stages ?? [];
  return stages.filter((stage) => stage.within === null).map((stage): WpRow => ({
    key: `plan:${stage.id}`, id: stage.id, name: stage.label, when: stage.when, does: stage.does, join: null, actors: wpStageActors(stage),
    shape: stage.optional ? 'optional' : stage.user ? 'ring' : 'fill',
    disabled: stage.revision_policy?.enabled.value === false || stage.policy?.enabled.value === 'off', line: wpStageLine(shown, stage), parts: [], cards: [],
    subs: [
      ...(shown.planning?.steps ?? []).filter((step) => step.parent === stage.id).map((step) => ({ key: step.id, step, line: wpStepLine(shown, step) })),
      ...stages.filter((sub) => sub.within === stage.id && !WP_FOLDED.has(sub.id)).map((sub) => ({ key: `plan:${sub.id}`, stage: sub })),
    ],
  }));
}

interface WpTree {
  node: WorkflowViewNode;
  children: WpTree[];
}

// Pass parents before children and siblings in display order.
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

const wpParts = (shown: WfShown, tree: WpTree): WpPart[] => tree.children.map((child): WpPart => (child.node.type === 'step' ? { card: wpCardOf(shown, child.node) }
  : { branch: child.node, name: Object.hasOwn(WP_COPY, child.node.id) ? WP_COPY[child.node.id]!.name : wpHuman(child.node.id), parts: wpParts(shown, child) }));

// Use template copy only for the matching children so the labels describe the steps shown.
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

type WpAnchor = { enter: number; leave: number };

// Pair only when an executor has exactly one Implement and one Fix outside parallel groups.
function wpFixPairs(shown: WfShown): Map<string, string> {
  const byId = new Map(shown.nodes.map((node) => [node.id, node]));
  const standalone = (step: WorkflowViewStep): boolean => {
    const seen = new Set<string>();
    for (let at = byId.get(step.parent); at !== undefined && !seen.has(at.id); at = at.parent === null ? undefined : byId.get(at.parent)) {
      seen.add(at.id);
      if (at.type === 'group' && at.kind === 'parallel') {
        return false;
      }
    }
    return true;
  };
  const byExecutor = new Map<string, { implement: WorkflowViewStep[]; fix: WorkflowViewStep[] }>();
  for (const node of shown.nodes) {
    if (node.type === 'step' && (node.action_handler === 'implement' || node.action_handler === 'fix') && standalone(node)) {
      const found = byExecutor.get(node.executor) ?? { implement: [], fix: [] };
      found[node.action_handler].push(node);
      byExecutor.set(node.executor, found);
    }
  }
  const pairs = new Map<string, string>();
  for (const { implement, fix } of byExecutor.values()) {
    if (implement.length === 1 && fix.length === 1) {
      pairs.set(fix[0]!.id, implement[0]!.id);
    }
  }
  return pairs;
}

// Fold Fix only when the preceding row is its paired Implement.
// Routes enter sequential groups at their first child and leave at their last.
// Routes to any node in a parallel group share its row.
function wpJobRows(shown: WfShown): { rows: WpRow[]; anchors: Map<string, WpAnchor> } {
  const rows: WpRow[] = [];
  const anchors = new Map<string, WpAnchor>();
  const pairs = wpFixPairs(shown);
  const visit = (tree: WpTree): void => {
    const node = tree.node;
    if (node.type === 'step') {
      const last = rows.at(-1);
      if (last !== undefined && last.key !== null && pairs.get(node.id) === last.key) {
        anchors.set(node.id, { enter: rows.length - 1, leave: rows.length - 1 });
        last.subs.push({ key: node.id, step: node, line: wpStepLine(shown, node) });
        return;
      }
      const words = wpStepWords(node, undefined, shown);
      const actor = wpStepActor(node);
      anchors.set(node.id, { enter: rows.length, leave: rows.length });
      rows.push({
        key: node.id, id: node.id, ...words, join: null, actors: [actor], shape: node.optional ? 'optional' : actor.token === 'you' ? 'ring' : 'fill',
        disabled: !node.enabled, line: wpStepLine(shown, node), parts: [], cards: [], subs: [],
      });
      return;
    }
    if (node.kind === 'parallel') {
      const parts = wpParts(shown, tree);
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
    tree.children.forEach(visit);
    const inner = tree.children.flatMap((child) => anchors.get(child.node.id) ?? []);
    if (inner.length > 0) {
      anchors.set(node.id, { enter: inner[0]!.enter, leave: inner.at(-1)!.leave });
    }
  };
  const root = wpTree(shown.nodes);
  if (root !== null) {
    visit(root);
  }
  // Count each Add a step row so route brackets still end at the right nodes.
  for (const place of fmOff() ? [] : wsStands(shown)) {
    const beside = anchors.get(place.row)!;
    const at = place.side === 'before' ? beside.enter : beside.leave + 1;
    rows.splice(at, 0, { add: place, key: null, id: '', name: wpNodeName(shown, place.anchor), when: '', does: '', join: null, actors: [], shape: 'fill', disabled: false, line: [], parts: [], cards: [], subs: [] });
    const moved = (row: number): number => (row < at ? row : row + 1);
    anchors.forEach(({ enter, leave }, id) => anchors.set(id, { enter: moved(enter), leave: moved(leave) }));
  }
  return { rows, anchors };
}

interface WpBracket {
  from: number;
  to: number;
  label: string;
  token: WpToken;
  ids: string[];
  lane: number;
}

function wpNodeName(shown: WfShown, id: string, rows: readonly WpRow[] = []): string {
  const node = shown.nodes.find((item) => item.id === id);
  if (node?.type === 'step') {
    return wpStepWords(node).name;
  }
  const row = rows.find((item) => item.key === null && item.id === id);
  return row?.name ?? (Object.hasOwn(WP_COPY, id) ? WP_COPY[id]!.name : wpHuman(id));
}

// Assign lanes shortest span first. Brackets that touch the same row need separate lanes.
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

function wpPlanningBrackets(planning: WorkflowViewPlanning, rows: readonly WpRow[]): WpBracket[] {
  const at = (id: string): number => rows.findIndex((row) => row.id === id || row.subs.some((sub) => 'stage' in sub && sub.stage.id === id));
  return planning.stages.flatMap((stage): WpBracket[] => {
    const from = at(stage.id);
    const to = stage.loop === null ? -1 : at(stage.loop.to);
    if (stage.loop === null || from < 0 || to < 0) {
      return [];
    }
    const unbound = wpNoRounds(stage.loop);
    const label = unbound !== null || stage.loop.rounds === null ? `Back to ${rows[to]!.name}; ${unbound}` : wpRouteText(to < from ? 'back' : 'go', rows[to]!.name, stage.loop.rounds, false);
    return [{ from, to, label, token: rows[to]!.actors[0]?.token ?? 'other', ids: [stage.id], lane: 0 }];
  });
}

function wpDot(actors: readonly WpActor[], shape: WpRow['shape'], sub: boolean): HTMLElement {
  const dot = el('span', `wp-dot wp-${shape} wp-a-${actors[0]?.token ?? 'other'}${sub ? ' wp-subdot' : ''}`);
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

function wpPick(key: string, name: string, className: string, onSelect: WpSelect): HTMLButtonElement {
  const pick = button(className, name, { wfstep: key });
  pick.setAttribute('aria-pressed', 'false');
  pick.addEventListener('click', () => onSelect(key));
  return pick;
}

function wpId(id: string): HTMLElement {
  const code = el('code', 'wp-id', id);
  code.hidden = !wp.ids;
  return code;
}

const wpTokens = (actors: readonly WpActor[]): string => actors.map((actor) => actor.token).join(' ');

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

// Key in-row returns by their source node.
type WpInnerMap = ReadonlyMap<string, readonly WpInner[]>;

const wpInnerLabels = (id: string, inner: WpInnerMap): HTMLElement[] => (inner.get(id) ?? []).map((route) => {
  const label = el('div', `wp-looplabel wp-inner wp-a-${route.token}`, `↺ ${route.label}`);
  label.dataset.wfroute = route.ids.join(' ');
  return label;
});

function wpCardBody(card: WpCard, onSelect: WpSelect, inner: WpInnerMap): HTMLElement[] {
  const head = el('div', 'wp-cardhead');
  head.append(wpPick(card.key, card.name, 'wp-cardname', onSelect), wpId(card.step.id), el('span', `wp-tag wp-a-${card.actor.token}`, card.actor.name));
  if (!card.step.enabled) {
    head.append(el('span', 'wp-offtag', 'off'));
  }
  if (card.when !== '') {
    head.append(el('span', 'wp-when', card.when));
  }
  return [head, el('p', 'wp-carddoes', card.does), ...wpLineNodes(card.line, card.key, card.name, onSelect), ...wpInnerLabels(card.step.id, inner)];
}

function wpPartBox(part: WpPart, onSelect: WpSelect, inner: WpInnerMap): HTMLElement {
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

// Include sub-step actors on the parent row so highlighting leaves matching sub-steps visible.
// Give the parent’s content its own actor tags so it can dim independently.
function wpRowOf(row: WpRow, index: number, brackets: readonly WpBracket[], inner: WpInnerMap, onSelect: WpSelect, stops: string | null): HTMLElement {
  const item = el('li', `wp-stage${row.disabled ? ' wp-off' : ''}`);
  item.dataset.wfrow = row.id;
  item.dataset.actors = wpTokens(wpDistinct([...row.actors, ...row.subs.flatMap(wpSubActors)]));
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
    title.append(el('span', 'wp-offtag', row.off ?? wpHere('off')));
  }
  if (row.when !== '') {
    title.append(el('span', 'wp-when', row.when));
  }
  item.append(title, own(el('p', 'wp-does', row.join === null ? row.does : `${row.does} ${row.join}`)), ...wpLineNodes(row.line, row.key ?? row.id, row.name, onSelect).map(own));
  if (row.parts.length > 0) {
    const cards = el('div', 'wp-cards');
    cards.append(...row.parts.map((part) => wpPartBox(part, onSelect, inner)));
    item.append(cards);
  }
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
    for (const entry of row.subs) {
      const actors = wpSubActors(entry);
      const step = 'step' in entry ? entry.step : null;
      const words = 'stage' in entry ? { name: entry.stage.label, when: entry.stage.when, does: entry.stage.does } : wpStepWords(entry.step);
      const planned = step === null || wpReadsPlan(step);
      const id = 'stage' in entry ? entry.stage.id : entry.step.id;
      const sub = el('li', `wp-sub${step !== null && !step.enabled ? ' wp-off' : ''}`);
      sub.dataset.wfrow = id;
      sub.dataset.actors = wpTokens(actors);
      const head = el('div', 'wp-title');
      head.append(
        wpPick(entry.key, words.name, 'wp-name', onSelect), wpId(id), ...(planned ? actors.map((actor) => el('span', `wp-tag wp-a-${actor.token}`, actor.name)) : []),
        ...(step === null || step.enabled ? [] : [el('span', 'wp-offtag', wpHere('off'))]), ...(planned ? [el('span', 'wp-when', words.when)] : []),
      );
      const optional = 'stage' in entry ? entry.stage.optional : planned && entry.step.optional;
      const shape = optional ? 'optional' : 'stage' in entry && entry.stage.user ? 'ring' : 'fill';
      sub.append(wpDot(actors, shape, true), head, el('p', 'wp-does', words.does), ...('step' in entry ? [...wpLineNodes(entry.line, entry.key, words.name, onSelect), ...wpInnerLabels(entry.step.id, inner)] : []));
      subs.append(sub);
    }
    item.append(subs);
  }
  if (stops !== null) {
    item.append(wpStopLineOf(stops));
  }
  return item;
}

function wpBand(label: string, note: string, rows: readonly WpRow[], brackets: WpBracket[], onSelect: WpSelect, inner: WpInnerMap = new Map(), stops: readonly (string | null)[] = []): HTMLElement {
  const band = el('section', 'wp-band');
  band.setAttribute('aria-label', label);
  const head = el('div', 'wp-head');
  head.append(el('h3', '', label), el('span', 'wp-note', note));
  band.style.setProperty('--lanes', String(wpLanes(brackets)));
  const list = el('ol', 'wp-rail');
  rows.forEach((row, index) => list.append(row.add === undefined ? wpRowOf(row, index, brackets, inner, onSelect, stops[index] ?? null) : wsRow(row.add, row.name, wpPieces(index, brackets))));
  band.append(head, list);
  return band;
}

function wpGate(pill: string, note: string): HTMLElement {
  const gate = el('div', 'wp-gate');
  gate.setAttribute('role', 'separator');
  gate.setAttribute('aria-label', `${pill}: ${note}`);
  gate.append(el('span', 'wp-pill', pill), el('span', 'wp-gatenote', note));
  return gate;
}

function wpRail(shown: WfShown, onSelect: WpSelect): HTMLElement {
  const rail = el('div', 'wp-railcard');
  rail.setAttribute('aria-label', 'How a ticket reaches main');
  if (shown.planning !== null) {
    const rows = wpPlanningRows(shown);
    rail.append(wpBand('Planning', shown.planning.note, rows, wpPlanningBrackets(shown.planning, rows), onSelect), wpGate('Start', 'the queue starts the job in its own worktree'));
  }
  const { rows, anchors } = wpJobRows(shown);
  const { brackets, inner } = wpJobRoutes(shown, rows, anchors);
  const stops = rows.map((row, index) => (row.add === undefined ? wpStopLine(shown, rows, anchors, index) : null));
  rail.append(wpBand('The job', 'after Start, on a branch of its own', rows, brackets, onSelect, inner, stops), ...wlBand(shown, onSelect));
  return rail;
}

function wpActorsOf(shown: WfShown): WpActor[] {
  const rows = [...wpPlanningRows(shown), ...wpJobRows(shown).rows, ...wlRows(shown)];
  const actors = wpDistinct(rows.flatMap((row) => [...row.actors, ...row.cards.map((card) => card.actor), ...row.subs.flatMap(wpSubActors)]));
  return actors.sort((a, b) => WP_ACTOR_ORDER.indexOf(a.token) - WP_ACTOR_ORDER.indexOf(b.token));
}
