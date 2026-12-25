// The checks of a whole workflow that its schema cannot express (src/workflow-schema.ts), on a
// document the schema accepted: unique IDs, every reference bound (executors, actions, commands,
// facts, nodes, resumed steps), each step's fields fit for its executor's kind and handler (a literal
// model only on an agent step, a person's skills only on a Claude or Codex agent step, each installed
// when the caller gives the installed names: ByPerson), the flow's graph, and where a workspace's message
// after the merge stands and what it holds. Each problem names the document path of the field at fault.
//
// The graph: nodes are numbered in depth-first child order, each with an entry and an exit (after
// its whole subtree). A transition whose destination's entry comes after its source's exit is
// forward; any other (backward, into its own subtree or onto itself) needs a cap, so every cycle
// is capped, except through a command edge (its when reads a command fact), which may say cap: null:
// the user's command is the bound on it. No other edge takes cap: null. A transition between two subtrees of the same parallel group is refused. A step that
// resumes another's session needs that step earlier on every path into it: control passes the
// entry and exit numbers in order, each to the next, and each transition goes from its source's
// exit to its destination's entry, so the resumed step must lie on every path from the flow's
// entry; it must also have no `when`, not be disabled, use the same agent binding and not sit in
// a sibling branch of a parallel group.
import { mrFormProblems } from './mr-form.js';
import { takesModel } from './workflow-agent.js';
import { evaluatePredicate } from './workflow-conditions.js';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, goesToFix, type Group, isGroup, MERGE_STAGE, MESSAGE_HANDLER, type Node, OWN_STEP_HANDLER, type Predicate, SKILL_STEPS, type Status, type Step, type Template } from './workflow-schema.js';

export type Path = readonly (string | number)[];
// A problem at path; alternatives: other paths at fault for the same problem (a duplicate ID's
// earlier occurrences, a field the problem also turns on), which the caller may cite instead.
export type Problem = { path: Path; message: string; alternatives?: Path[] };

export type Placed = { node: Node; path: Path; ancestors: Node[]; entry: number; exit: number };

// Whether a transition from one placed node to another is backward, into the source's own subtree
// or onto itself: the edges that need a cap, and the only ones the evaluator charges.
export const isBackward = (from: Placed, to: Placed): boolean => to.entry <= from.exit;

// The user's commands a workflow may route, each with the template fact its edges read.
export const COMMAND_KINDS = ['say', 'fix', 'clean', 'review', 'accept', 'settle', 'simplify', 'retry'] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];
export const COMMAND_FACTS: Readonly<Record<CommandKind, string>> = Object.freeze(Object.fromEntries(COMMAND_KINDS.map((kind) => [kind, `command_${kind}`])) as Record<CommandKind, string>);
export const COMMAND_FACT_SET: ReadonlySet<string> = new Set(Object.values(COMMAND_FACTS));

// Whether a predicate reads one of the facts, at any depth.
export function readsFact(predicate: Predicate, facts: ReadonlySet<string>): boolean {
  if ('fact' in predicate) {
    return facts.has(predicate.fact);
  }
  if ('result' in predicate) {
    return false;
  }
  if ('all' in predicate) {
    return predicate.all.some((inner) => readsFact(inner, facts));
  }
  if ('any' in predicate) {
    return predicate.any.some((inner) => readsFact(inner, facts));
  }
  return readsFact(predicate.not, facts);
}

// Whether a transition is a command edge: its when reads a command fact (any, or the given command's).
export const isCommandTransition = (transition: { when?: Predicate }, kind?: CommandKind): boolean =>
  transition.when !== undefined && readsFact(transition.when, kind === undefined ? COMMAND_FACT_SET : new Set([COMMAND_FACTS[kind]]));

// The ownership facts, by the handler of the Implementer step whose bound attempt is the newest.
export const OWNERSHIP_FACTS = { implement: 'owns_implement', fix: 'owns_fix' } as const;
type Owner = keyof typeof OWNERSHIP_FACTS;
const OWNERS: readonly Owner[] = ['implement', 'fix'];
type StockTransition = { id: string; from: { node: string; status: Status }; to: string; when: Predicate; cap: null };

// classic.yaml's command edges, in its order: [id, from node, from status, the facts its when's all
// reads (each equal to true), to]; each uncapped (cap: null). The user's Accept (Skip at the
// simplification's offer), Simplify, Retry, and Say back to the Implementer step that owns the change.
const STOCK_ROWS: readonly (readonly [string, string, Status, readonly string[], string])[] = [
  ...(['gate_rounds', 'gate_budget', 'gate_failed', 'review_churn', 'review_disputed'] as const).map((stop) => [`accept_${stop}`, 'review_round', 'needs_human', ['command_accept', stop], 'mr_prep'] as const),
  ['accept_iteration_limit', 'review_round', 'findings', ['command_accept', 'iteration_limit'], 'mr_prep'],
  ['skip_simplify', 'simplify', 'needs_human', ['command_accept', 'simplify_offered'], 'mr_prep'],
  ['apply_simplify', 'simplify', 'needs_human', ['command_simplify', 'simplify_offered'], 'fix'],
  ['accept_tests_failed', 'mr_prep', 'fail', ['command_accept', 'tests_failed'], 'mr_prep'],
  ['accept_e2e_failed', 'mr_prep', 'fail', ['command_accept', 'e2e_failed'], 'mr_prep'],
  ['retry_tests_unavailable', 'mr_prep', 'needs_human', ['command_retry', 'tests_unavailable'], 'mr_prep'],
  ['retry_e2e_unavailable', 'mr_prep', 'needs_human', ['command_retry', 'e2e_unavailable'], 'mr_prep'],
  ...([['gate_rounds', 'review_round', 'needs_human'], ['gate_budget', 'review_round', 'needs_human'], ['gate_failed', 'review_round', 'needs_human'], ['review_churn', 'review_round', 'needs_human'],
    ['review_disputed', 'review_round', 'needs_human'], ['iteration_limit', 'review_round', 'findings'], ['simplify', 'simplify', 'needs_human']] as const)
    .flatMap(([stop, node, status]) => OWNERS.map((owner) => [`say_${stop}_${owner}`, node, status, ['command_say', stop === 'simplify' ? 'simplify_offered' : stop, OWNERSHIP_FACTS[owner]], owner] as const)),
  ...OWNERS.map((owner) => [`say_escalated_${owner}`, owner, 'needs_human', ['command_say', 'escalated'], owner] as const),
  ...([['tests_failed', 'fail'], ['e2e_failed', 'fail'], ['tests_unavailable', 'needs_human'], ['e2e_unavailable', 'needs_human']] as const)
    .flatMap(([stop, status]) => OWNERS.map((owner) => [`say_${stop}_${owner}`, 'mr_prep', status, ['command_say', stop, OWNERSHIP_FACTS[owner]], owner] as const)),
  // A rebase conflict at Commit its resolution turn could not resolve (src/execution/workflow-commit-conflict.ts).
  ...OWNERS.map((owner) => [`say_mr_conflict_${owner}`, 'commit', 'needs_human', ['command_say', 'mr_conflict', OWNERSHIP_FACTS[owner]], owner] as const),
];

// classic.yaml's command edges as its transitions.
export const STOCK_EDGES: readonly StockTransition[] = STOCK_ROWS.map(([id, node, status, facts, to]) => ({ id, from: { node, status }, to, when: { all: facts.map((fact) => ({ fact, equals: true })) }, cap: null }));

// A value's JSON with its object keys sorted, at every depth.
const sortedJson = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) => (inner !== null && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner));

// Whether a transition is a stock edge: in a workflow of the classic template (its ID), exactly one
// of STOCK_EDGES, field for field.
export function isStockTransition(templateId: string, transition: object & { id?: unknown }): boolean {
  const stock = templateId === 'classic' ? STOCK_EDGES.find((each) => each.id === transition.id) : undefined;
  return stock !== undefined && sortedJson(stock) === sortedJson(transition);
}

// Every node of the flow in depth-first child order, with its path, its ancestors (itself last)
// and its entry and exit numbers.
export function place(flow: Group): Placed[] {
  const placed: Placed[] = [];
  let counter = 0;
  const visit = (node: Node, path: Path, ancestors: Node[]): void => {
    const entry: Placed = { node, path, ancestors: [...ancestors, node], entry: counter++, exit: 0 };
    placed.push(entry);
    if (isGroup(node)) {
      node.children.forEach((child, index) => visit(child, [...path, 'children', index], entry.ancestors));
    }
    entry.exit = counter++;
  };
  visit(flow, ['flow'], []);
  return placed;
}

// Whether a and b lie in two different child subtrees of one parallel group.
function siblingBranches(a: Placed, b: Placed): boolean {
  let common: Node | undefined;
  for (let index = 0; index < Math.min(a.ancestors.length, b.ancestors.length) && a.ancestors[index] === b.ancestors[index]; index += 1) {
    common = a.ancestors[index];
  }
  return common !== undefined && isGroup(common) && common.kind === 'parallel' && common !== a.node && common !== b.node;
}

// The agent handlers a step's skills are given to: a step of any other executor takes none.
export const SKILL_HANDLERS: readonly string[] = ['claude', 'codex'];

// Whether a person wrote the list of skills at a path, in a settings file or a Task: its skills must be
// installed and its step must take them. The template's own list is never at fault for either: a skill
// that is not installed is passed over at the launch, and a list that no launch uses is left out of the
// effective workflow (dropUnusedLists).
export type ByPerson = (path: Path) => boolean;
const everyList: ByPerson = () => true;

class Checker {
  readonly problems: Problem[] = [];
  readonly #workflow: Template;
  readonly #placed: Placed[];
  readonly #byId = new Map<string, Placed>();
  readonly #steps: Placed[];
  readonly #facts: ReadonlySet<string>;
  readonly #registered: ReadonlySet<string> | undefined;
  readonly #skillRules: boolean;
  readonly #byPerson: ByPerson;

  constructor(workflow: Template, registered: ReadonlySet<string> | undefined, skillRules: boolean, byPerson: ByPerson) {
    this.#registered = registered;
    this.#skillRules = skillRules;
    this.#byPerson = byPerson;
    this.#workflow = workflow;
    this.#placed = place(workflow.flow);
    this.#steps = this.#placed.filter((placed) => !isGroup(placed.node));
    this.#facts = new Set(workflow.facts ?? []);
  }

  #problem(path: Path, message: string, alternatives?: Path[]): void {
    this.problems.push({ path, message, ...(alternatives !== undefined ? { alternatives } : {}) });
  }

  check(): Problem[] {
    this.#uniqueNodes();
    this.#actions();
    for (const placed of this.#steps) {
      this.#step(placed);
    }
    if (this.#skillRules) {
      this.#parallelSkills();
    }
    this.#transitions();
    this.#baselines();
    return this.problems;
  }

  // A command binding that opts into the E2E comparison (baseline) is run only by e2e command steps:
  // each step naming it has an action (bindings.actions) of the handler e2e whose executor binding is
  // a command one. The problem names the binding's baseline, the step's action as its alternative.
  #baselines(): void {
    const { executors = {}, actions = {}, commands = {} } = this.#workflow.bindings;
    for (const [name, binding] of Object.entries(commands)) {
      if (!('baseline' in binding) || binding.baseline === undefined) {
        continue;
      }
      for (const placed of this.#steps) {
        const step = placed.node as Step;
        if (step.command !== name) {
          continue;
        }
        const action = Object.hasOwn(actions, step.action) ? actions[step.action]! : undefined;
        const executor = action !== undefined && Object.hasOwn(executors, action.executor) ? executors[action.executor]! : undefined;
        if (action?.handler !== 'e2e' || executor?.kind !== 'command') {
          this.#problem(['bindings', 'commands', name, 'baseline'], 'Only an e2e command step runs a command with a baseline.', [[...placed.path, 'action']]);
        }
      }
    }
  }

  // The children of a parallel group bound to one action handler carry one skills list (absent and
  // empty alike): a launch of that handler cannot tell them apart, so none may take a sibling's.
  #parallelSkills(): void {
    const actions = this.#workflow.bindings.actions ?? {};
    for (const placed of this.#placed) {
      const group = placed.node;
      if (!isGroup(group) || group.kind !== 'parallel') {
        continue;
      }
      const first = new Map<string, { list: string; index: number }>();
      group.children.forEach((child, index) => {
        const handler = isGroup(child) || !Object.hasOwn(actions, child.action) ? undefined : actions[child.action]!.handler;
        if (handler === undefined) {
          return;
        }
        const list = JSON.stringify((child as Step).skills ?? []);
        const seen = first.get(handler);
        if (seen === undefined) {
          first.set(handler, { list, index });
        } else if (seen.list !== list) {
          this.#problem([...placed.path, 'children', index, 'skills'], 'Parallel steps of one handler take the same skills.', [[...placed.path, 'children', seen.index, 'skills']]);
        }
      });
    }
  }

  #uniqueNodes(): void {
    const seen = new Map<string, Placed[]>();
    for (const placed of this.#placed) {
      const earlier = seen.get(placed.node.id);
      if (earlier === undefined) {
        seen.set(placed.node.id, [placed]);
        this.#byId.set(placed.node.id, placed);
      } else {
        this.#problem([...placed.path, 'id'], 'Duplicate node ID.', earlier.map((other) => [...other.path, 'id']));
        earlier.push(placed);
      }
    }
  }

  #actions(): void {
    const executors = this.#workflow.bindings.executors ?? {};
    for (const [name, action] of Object.entries(this.#workflow.bindings.actions ?? {})) {
      const executor = Object.hasOwn(executors, action.executor) ? executors[action.executor] : undefined;
      if (executor === undefined) {
        this.#problem(['bindings', 'actions', name, 'executor'], 'Unknown executor.');
      } else if (executor.kind !== 'agent' && action.settings !== undefined && Object.hasOwn(action.settings, 'effort')) {
        this.#problem(['bindings', 'actions', name, 'settings', 'effort'], 'Only agent actions take an effort.', [['bindings', 'actions', name, 'executor'], ['bindings', 'executors', action.executor, 'kind']]);
      }
    }
  }

  // A step's checks. A problem that also turns on another field (the step's executor for what its
  // kind allows and the kind of the executor binding it names, the action binding's executor, the
  // resumed step's fields for a resume) names that field as its alternative, so an overlay that
  // changed it is the one cited.
  #step(placed: Placed): void {
    const step = placed.node as Step;
    const at = (field: string): Path => [...placed.path, field];
    const byExecutor = [at('executor'), ['bindings', 'executors', step.executor, 'kind']];
    const { executors = {}, actions = {}, commands = {} } = this.#workflow.bindings;
    const executor = Object.hasOwn(executors, step.executor) ? executors[step.executor] : undefined;
    if (executor === undefined) {
      this.#problem(at('executor'), 'Unknown executor.');
    }
    const action = Object.hasOwn(actions, step.action) ? actions[step.action] : undefined;
    if (action === undefined) {
      this.#problem(at('action'), 'Unknown action.');
    } else if (executor !== undefined && action.executor !== step.executor) {
      this.#problem(at('action'), 'The action is bound to another executor.', [at('executor'), ['bindings', 'actions', step.action, 'executor']]);
    }
    if (step.when !== undefined) {
      this.#predicate(step.when, at('when'));
    }
    if (step.enabled === false && step.optional !== true) {
      this.#problem(at('enabled'), 'Only an optional step can be disabled.');
    }
    // Each skill of a person's list installed (a claim's, Save's or sf workflow validate's check).
    const listed = (step.skills ?? []).length > 0 && this.#byPerson(at('skills')) ? step.skills! : [];
    listed.forEach((skill, index) => {
      if (this.#registered !== undefined && !this.#registered.has(skill)) {
        this.#problem(at('skills'), notInstalled(index));
      }
    });
    if (executor === undefined) {
      return;
    }
    if (this.#skillRules && listed.length > 0 && (executor.kind !== 'agent' || !SKILL_HANDLERS.includes(executor.handler))) {
      this.#problem(at('skills'), 'Only a Claude or Codex agent step takes skills.', [...byExecutor, ['bindings', 'executors', step.executor, 'handler']]);
    }
    if (step.model !== undefined && step.model !== null && executor.kind !== 'agent') {
      this.#problem(at('model'), 'Only an agent step takes a model.', byExecutor);
    }
    if (executor.kind === 'command') {
      if (step.command === undefined) {
        this.#problem(at('command'), 'A command step requires command.', byExecutor);
      } else if (!Object.hasOwn(commands, step.command)) {
        this.#problem(at('command'), 'Unknown command.');
      }
      for (const field of ['lock', 'ports'] as const) {
        if (step[field] === undefined) {
          this.#problem(at(field), `A command step requires ${field}.`, byExecutor);
        }
      }
    } else {
      for (const field of ['command', 'lock', 'ports'] as const) {
        if (step[field] !== undefined) {
          this.#problem(at(field), `Only a command step takes ${field}.`, byExecutor);
        }
      }
    }
    this.#effort(step, executor, at);
    if (step.session !== undefined && step.session !== 'fresh') {
      this.#resume(placed, step.session.resume, executor.kind === 'agent');
    }
  }

  #effort(step: Step, executor: { kind: string; handler: string }, at: (field: string) => Path): void {
    const binding = (field: string): Path[] => [at('executor'), ['bindings', 'executors', step.executor, field]];
    const byExecutor = binding('kind');
    if (executor.kind !== 'agent') {
      if (step.effort !== undefined && step.effort !== null) {
        this.#problem(at('effort'), 'Only an agent step takes an effort.', byExecutor);
      }
      if (step.escalate === true) {
        this.#problem(at('escalate'), 'Only an agent step escalates.', byExecutor);
      }
      return;
    }
    const ladder: readonly string[] | undefined = executor.handler === 'claude' ? CLAUDE_EFFORTS : executor.handler === 'codex' ? CODEX_EFFORTS : undefined;
    if (ladder === undefined || step.effort === undefined || step.effort === null) {
      return;
    }
    if (!ladder.includes(step.effort)) {
      this.#problem(at('effort'), `Effort must be one of ${ladder.join(', ')}.`, binding('handler'));
    } else if (step.escalate === true && step.effort === ladder.at(-1)) {
      this.#problem(at('escalate'), 'There is no effort above this step\'s to escalate to.', [at('effort')]);
    }
  }

  #resume(placed: Placed, target: string, agent: boolean): void {
    const at: Path = [...placed.path, 'session', 'resume'];
    const step = placed.node as Step;
    const resumed = this.#byId.get(target);
    const of = (field: string): Path[] => (resumed === undefined ? [] : [[...resumed.path, field]]);
    if (!agent) {
      this.#problem(at, 'Only an agent step resumes a session.', [[...placed.path, 'executor'], ['bindings', 'executors', step.executor, 'kind']]);
    } else if (resumed === undefined || isGroup(resumed.node)) {
      this.#problem(at, 'Unknown step.');
    } else if (resumed === placed) {
      this.#problem(at, 'A step cannot resume itself.');
    } else if ((resumed.node as Step).executor !== step.executor) {
      this.#problem(at, 'The resumed step uses another agent binding.', [[...placed.path, 'executor'], ...of('executor')]);
    } else if ((resumed.node as Step).enabled === false) {
      this.#problem(at, 'The resumed step is disabled.', of('enabled'));
    } else if ((resumed.node as Step).when !== undefined) {
      this.#problem(at, 'The resumed step is conditional.', of('when'));
    } else if (siblingBranches(resumed, placed)) {
      this.#problem(at, 'The resumed step is in a sibling branch of a parallel group.');
    } else if (!this.#onEveryPath(resumed, placed)) {
      this.#problem(at, 'The resumed step does not run earlier on every path into this step.');
    }
  }

  // Whether every path from the flow's entry to target's entry passes through via. The points are
  // the nodes' entry and exit numbers, groups (empty ones too) as well as steps: control moves
  // from each number to the next, and each transition from its source's exit to its destination's
  // entry. A step's exit follows only its own entry, so blocking via's entry blocks the step.
  #onEveryPath(via: Placed, target: Placed): boolean {
    const end = this.#placed.length * 2;
    const jumps = new Map<number, number[]>();
    for (const transition of this.#workflow.transitions ?? []) {
      const from = this.#byId.get(transition.from.node);
      const to = this.#byId.get(transition.to);
      if (from !== undefined && to !== undefined) {
        jumps.set(from.exit, [...(jumps.get(from.exit) ?? []), to.entry]);
      }
    }
    const seen = new Set<number>([via.entry]);
    const queue = [0];
    for (const point of queue) {
      if (point === target.entry) {
        return false;
      }
      if (seen.has(point)) {
        continue;
      }
      seen.add(point);
      queue.push(...(point + 1 < end ? [point + 1] : []), ...(jumps.get(point) ?? []));
    }
    return true;
  }

  #predicate(predicate: Predicate, at: Path): void {
    if ('fact' in predicate) {
      if (!this.#facts.has(predicate.fact)) {
        this.#problem([...at, 'fact'], 'Undeclared fact.');
      }
    } else if ('result' in predicate) {
      if (!this.#byId.has(predicate.result)) {
        this.#problem([...at, 'result'], 'Unknown node.');
      }
    } else if ('all' in predicate) {
      predicate.all.forEach((inner, index) => this.#predicate(inner, [...at, 'all', index]));
    } else if ('any' in predicate) {
      predicate.any.forEach((inner, index) => this.#predicate(inner, [...at, 'any', index]));
    } else {
      this.#predicate(predicate.not, [...at, 'not']);
    }
  }

  #transitions(): void {
    const seen = new Map<string, Path[]>();
    (this.#workflow.transitions ?? []).forEach((transition, index) => {
      const at = (...field: (string | number)[]): Path => ['transitions', index, ...field];
      const earlier = seen.get(transition.id);
      if (earlier !== undefined) {
        this.#problem(at('id'), 'Duplicate transition ID.', earlier);
      }
      seen.set(transition.id, [...(earlier ?? []), at('id')]);
      const from = this.#byId.get(transition.from.node);
      const to = this.#byId.get(transition.to);
      if (from === undefined) {
        this.#problem(at('from', 'node'), 'Unknown node.');
      }
      if (to === undefined) {
        this.#problem(at('to'), 'Unknown node.');
      }
      if (transition.when !== undefined) {
        this.#predicate(transition.when, at('when'));
      }
      if (from === undefined || to === undefined) {
        return;
      }
      const command = isCommandTransition(transition);
      if (siblingBranches(from, to)) {
        this.#problem(at('to'), 'A transition cannot join two branches of a parallel group.');
      } else if (transition.cap === null && !command) {
        this.#problem(at('cap'), 'Only a command edge may be uncapped (cap: null).', [at('when')]);
      } else if (isBackward(from, to) && transition.cap === undefined) {
        this.#problem(at('cap'), command ? 'A backward or self transition requires a cap (a command edge may say cap: null).' : 'A backward or self transition requires a cap.');
      }
    });
  }
}

// The problems of a workflow the schema accepted, in document order of the checks; none when it
// is valid. registered: the installed skills' names the skills of every step's list by a person must be
// among (a claim's, Save's and sf workflow validate's check); without it, none is checked. skillRules
// false (a pinless snapshot's workflow, written before skill selection): no skills-only-on-agents
// or parallel-skills rule. byPerson: ByPerson; without it, every list is a person's.
export function checkWorkflow(workflow: Template, registered?: ReadonlySet<string>, skillRules = true, byPerson: ByPerson = everyList): Problem[] {
  return new Checker(workflow, registered, skillRules, byPerson).check();
}

// The refusal of a listed skill that is not installed: its one-based place, never its name.
const notInstalled = (index: number): string => `Skill ${index + 1} is not installed (sf skills lists the installed ones).`;

// The problems of the planning stages' skills (each checker's of the plan check, the plan revision's
// and the planner's), as checkWorkflow's of the steps': each of a person's list must be among registered,
// the installed skills' names; without it, none is checked.
export function planningSkillProblems(workflow: Template, registered?: ReadonlySet<string>, byPerson: ByPerson = everyList): Problem[] {
  return registered === undefined ? [] : (workflow.planning?.stages ?? []).flatMap((stage, at) => {
    const lists: Array<[Path, readonly string[] | undefined]> = [[['claude', 'skills'], stage.claude?.skills], [['codex', 'skills'], stage.codex?.skills], [['skills'], stage.skills]];
    return lists.flatMap(([field, names = []]) => {
      const path: Path = ['planning', 'stages', at, ...field];
      return names.length === 0 || !byPerson(path) ? [] : names.flatMap((name, index) => (registered.has(name) ? [] : [{ path, message: notInstalled(index) }]));
    });
  });
}

const handlerIn = (bindings: Readonly<Record<string, { handler: string }>> | undefined, name: string): string | undefined => (bindings !== undefined && Object.hasOwn(bindings, name) ? bindings[name]!.handler : undefined);

// Whether a step's launch uses a list of skills: a Claude or Codex agent step whose action's resolved
// handler is one of SKILL_STEPS.
export function takesSkills({ bindings: { executors, actions } }: Pick<Template, 'bindings'>, step: Step): boolean {
  return Object.hasOwn(executors ?? {}, step.executor) && executors![step.executor]!.kind === 'agent' && SKILL_HANDLERS.includes(handlerIn(executors, step.executor)!)
    && (SKILL_STEPS as readonly unknown[]).includes(handlerIn(actions, step.action));
}

// The problems of the steps' skills that no launch would use, in a loaded layer: a person's list that
// names one on a Claude or Codex agent step (any other step is Checker's to refuse) whose launch takes none.
export function skillProblems(workflow: Template, byPerson: ByPerson = everyList): Problem[] {
  return place(workflow.flow).flatMap(({ node, path }) => (isGroup(node) || (node.skills ?? []).length === 0
    || !SKILL_HANDLERS.includes(handlerIn(workflow.bindings.executors, node.executor) ?? '') || takesSkills(workflow, node) || !byPerson([...path, 'skills'])
    ? [] : [{ path: [...path, 'skills'], message: 'This step\'s launch takes no skills.' }]));
}

// The template's own lists taken off the steps whose launch takes no skills, in place: a workspace may
// give such a step another executor or action, and nothing then says that the list has an effect.
export function dropUnusedLists(workflow: Template, byPerson: ByPerson): void {
  for (const { node, path } of place(workflow.flow)) {
    if (!isGroup(node) && node.skills !== undefined && !takesSkills(workflow, node) && !byPerson([...path, 'skills'])) {
      delete node.skills;
    }
  }
}

// The problems of the actions' run_on (where the test command runs, src/execution/workflow-command-settings.ts),
// for a workflow checkWorkflow accepted (a loaded layer's; in a frozen snapshot any other value means
// here): only the action with the handler tests takes it, and only here or github.
export function runOnProblems(workflow: Template): Problem[] {
  return Object.entries(workflow.bindings.actions ?? {}).flatMap(([name, { handler, settings }]) => (
    settings === undefined || !Object.hasOwn(settings, 'run_on') ? [] : runOnProblem(name, handler, settings.run_on) ?? []));
}

// The problem of the run_on of the action name with this handler, or undefined; both as a file has them,
// whatever the schema says of them (a handler that is missing is the schema's to refuse).
export function runOnProblem(name: string | number, handler: unknown, runOn: unknown): Problem | undefined {
  const action: Path = ['bindings', 'actions', name];
  const path: Path = [...action, 'settings', 'run_on'];
  if (handler !== undefined && handler !== 'tests') {
    return { path, message: 'Only the action with the handler tests takes run_on.', alternatives: [[...action, 'handler']] };
  }
  return runOn === 'here' || runOn === 'github' ? undefined : { path, message: 'Expected "here" or "github".' };
}

// The problems of the steps' literal models that no launch can apply, for a workflow checkWorkflow
// accepted (a loaded layer's; in a frozen snapshot the launch uses its setting): a literal on an agent step
// whose resolved handler and executor are none of the launches that take one (src/workflow-agent.ts),
// and different models (absent and null alike) on the children of a parallel group bound to one
// action handler, whose launches cannot tell them apart (one problem per handler of a group). Each
// names model fields the workflow holds.
export function modelProblems(workflow: Template): Problem[] {
  const { executors = {}, actions = {} } = workflow.bindings;
  const problems: Problem[] = [];
  const actionOf = (step: Step): (typeof actions)[string] | undefined => (Object.hasOwn(actions, step.action) ? actions[step.action] : undefined);
  for (const { node, path } of place(workflow.flow)) {
    if (!isGroup(node)) {
      const executor = Object.hasOwn(executors, node.executor) ? executors[node.executor] : undefined;
      if (typeof node.model === 'string' && executor?.kind === 'agent' && !takesModel(executor, actionOf(node))) {
        problems.push({ path: [...path, 'model'], message: 'This step\'s launch takes no model.' });
      }
      continue;
    }
    const byHandler = new Map<string, Array<{ model: Step['model']; path: Path }>>();
    for (const [index, child] of (node.kind === 'parallel' ? node.children : []).entries()) {
      const handler = isGroup(child) ? undefined : actionOf(child)?.handler;
      if (!isGroup(child) && handler !== undefined) {
        byHandler.set(handler, [...(byHandler.get(handler) ?? []), { model: child.model, path: [...path, 'children', index, 'model'] }]);
      }
    }
    for (const steps of byHandler.values()) {
      const differs = (step: { model: Step['model'] }): boolean => (step.model ?? null) !== (steps[0]!.model ?? null);
      if (!steps.some(differs)) {
        continue;
      }
      // Only fields that exist are cited: a child without a model has no line to point at.
      const written = steps.filter((step) => step.model !== undefined);
      const [cited, ...alternatives] = [...written.filter(differs), ...written.filter((step) => !differs(step))].map((step) => step.path);
      problems.push({ path: cited!, message: 'Parallel steps of one handler take the same model.', alternatives });
    }
  }
  return problems;
}

// The action handler of a flow's node by the workflow's bindings; none for a group.
const handlerOf = ({ bindings: { actions = {} } }: Pick<Template, 'bindings'>, node: Node | undefined): string | undefined => (
  node === undefined || isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler
);

// The node before a placed one in the job's own sequence (the flow's top group, when it is a sequential
// one); undefined elsewhere and for its first node.
function before(flow: Group, { ancestors, path }: Placed): { node: Node; path: Path } | undefined {
  const index = Number(path.at(-1));
  return ancestors.length === 2 && flow.kind === 'sequential' && index > 0 ? { node: flow.children[index - 1]!, path: ['flow', 'children', index - 1] } : undefined;
}

// The workspace's own step (action handler OWN_STEP_HANDLER): the first that stands where one may, in the
// job's own sequence right after a step whose handler is implement. Any other is refused (ownStepProblems).
export function ownStep(workflow: Pick<Template, 'flow' | 'bindings'>): { step: Step; path: Path } | undefined {
  const found = place(workflow.flow).find((placed) => handlerOf(workflow, placed.node) === OWN_STEP_HANDLER && handlerOf(workflow, before(workflow.flow, placed)?.node) === 'implement');
  return found === undefined ? undefined : { step: found.node as Step, path: found.path };
}

// The fields an own step does not take, each with what to do instead.
const NOT_ON_OWN_STEP = {
  session: 'it always runs in a session of its own',
  hooks: 'put them on the implement step',
  principles: 'write them into a skill the step names',
  escalate: 'set the effort it needs in effort',
  budget: 'set the run\'s limits instead',
  floor: 'it does not count as a review of the quality floor',
} as const satisfies Partial<Record<keyof Step, string>>;

// The problems of a workspace's own steps, each at the field at fault: an own step names a skill, runs
// on Claude, is the one that ownStep finds, takes none of NOT_ON_OWN_STEP and leads to a Fix that runs
// (fixProblems); findings belongs to an own step alone, and no other step resumes its session. With them
// the problems of every step's title and template (src/mr-form.ts's mrFormProblems).
export function ownStepProblems(workflow: Template): Problem[] {
  const { executors = {} } = workflow.bindings;
  const standing = ownStep(workflow)?.step;
  return place(workflow.flow).flatMap((placed): Problem[] => {
    const step = placed.node;
    if (isGroup(step)) {
      return [];
    }
    const at = (field: string): Path => [...placed.path, field];
    const byAction: Path[] = [at('action'), ['bindings', 'actions', step.action, 'handler']];
    const problems: Problem[] = mrFormProblems(step, handlerOf(workflow, step) === 'mr_text').map(({ field, message }) => ({ path: at(field), message, alternatives: byAction }));
    if (handlerOf(workflow, step) !== OWN_STEP_HANDLER) {
      const resumes = standing !== undefined && typeof step.session === 'object' && step.session.resume === standing.id;
      return [
        ...problems,
        ...(step.findings === undefined ? [] : [{ path: at('findings'), message: 'Only a step with the action skill takes findings: remove it here.', alternatives: byAction }]),
        ...(resumes ? [{ path: [...at('session'), 'resume'], message: `No step goes on in the session of ${standing.id}, which ends with that step: resume implement instead.` }] : []),
      ];
    }
    if ((step.skills ?? []).length === 0) {
      problems.push({ path: at('skills'), message: 'A step with the action skill needs at least one skill: name it in skills, for example skills: [human-review].', alternatives: [at('action')] });
    }
    if (step !== standing) {
      const previous = before(workflow.flow, placed);
      const after = handlerOf(workflow, previous?.node);
      problems.push(after === OWN_STEP_HANDLER || after === 'implement'
        ? { path: at('action'), message: 'Only one step with the action skill can stand after implement: name the skills of both in the skills of one step.' }
        : { path: at('action'), message: 'A step with the action skill stands right after implement in the job\'s own sequence: insert it with after: implement.', ...(previous === undefined ? {} : { alternatives: [[...previous.path, 'action']] }) });
    }
    const executor = Object.hasOwn(executors, step.executor) ? executors[step.executor]! : undefined;
    if (executor !== undefined && (executor.kind !== 'agent' || executor.handler !== 'claude')) {
      problems.push({ path: at('executor'), message: 'Only Claude runs a step with the action skill: write executor: claude and action: skill.', alternatives: [['bindings', 'executors', step.executor, 'handler'], ['bindings', 'executors', step.executor, 'kind'], at('action')] });
    }
    for (const [field, instead] of Object.entries(NOT_ON_OWN_STEP)) {
      if (Object.hasOwn(step, field)) {
        problems.push({ path: at(field), message: `A step with the action skill takes no ${field}: ${instead}.`, alternatives: [at('action')] });
      }
    }
    return step === standing ? [...problems, ...fixProblems(workflow, step, at)] : problems;
  });
}

// The problems of the step fix beside an own step, which leads there in two ways: by its findings (the
// transition <id>-fix, for findings: fix), and, for both values of findings, by the user's message once
// the step failed (entryStep, src/execution/workflow-command.ts). Either enters it only when its when is
// true with a Fix due, and one that asks for more than the fact fix_due could be false or unknown there:
// the findings would be sent nowhere, and the message would start Implement again and this step after it;
// and only a step whose handler is fix takes them. After a pass the evaluator meets it on the way to the
// review round: a when that can be true then (or none at all) would start a Fix of nothing, which stops
// the job. No Fix is due then and no simplification has run; what else such a when reads can be true.
// None for a step that is off, and for a workflow without a step fix (the template has one, which no
// settings file takes away).
function fixProblems(workflow: Template, step: Step, at: (field: string) => Path): Problem[] {
  const nodes = place(workflow.flow);
  const fix = nodes.find(({ node }) => node.id === 'fix');
  if (step.enabled === false || fix === undefined || isGroup(fix.node)) {
    return [];
  }
  const { when } = fix.node;
  const needs = `The step ${step.id} needs the step fix for ${goesToFix(step) ? 'its findings and for ' : ''}a message when it failed`;
  const problems: Problem[] = [];
  if (handlerOf(workflow, fix.node) !== 'fix') {
    problems.push({ path: [...fix.path, 'action'], message: `${needs}, so that step must have the action fix: write action: fix.`, alternatives: [['bindings', 'actions', fix.node.action, 'handler'], at('action'), at('enabled')] });
  }
  const passed = { status: 'pass', findings: [] } as const;
  const implement = before(workflow.flow, nodes.find(({ node }) => node === step)!)!.node.id;
  const onPass = when === undefined || evaluatePredicate(when, { facts: { fix_due: false, simplify_due: false }, results: { [implement]: passed, [step.id]: passed } });
  if (when !== undefined && evaluatePredicate(when, { facts: { fix_due: true }, results: {} }) !== true) {
    problems.push({ path: [...fix.path, 'when'], message: `${needs}, but this condition can skip it: write when: {fact: fix_due, equals: true}.`, alternatives: [at('action'), at('enabled')] });
  } else if (onPass !== false) {
    problems.push({ path: [...fix.path, 'when'], message: `When the step ${step.id} asks for no change, the reviews follow, but the step fix could start instead: write when: {fact: fix_due, equals: true}.`, alternatives: [at('action'), at('enabled')] });
  }
  return problems;
}

// The refusals of a workspace's message after the merge (action handler MESSAGE_HANDLER), by its place
// and by its field; none quotes a value.
const AFTER_JOB = 'After the job only a message can stand, right after the merge: write after: merge and action: message.';
const ONLY_AFTER_MERGE = 'A step with the action message stands only after the merge: add it with insert_after and after: merge.';
const NOT_SHARED = 'Set per workspace: a step after the merge sends something outside, so it stands only in a workspace\'s own file.';
const MESSAGE_FIELDS: Readonly<Record<string, string>> = {
  executor: 'The factory sends the message itself: write executor: builtin.',
  to: 'to is the name of the line in auth.env that holds the address, never the address itself: SF_, capital letters, digits and _, and _SECRET at the end, for example SF_TEAM_SECRET.',
  text: 'text is the message, from 1 to 2,000 characters.',
};
const OTHER_FIELD = 'A step with the action message takes only id, executor, action, to and text: remove it here.';
const MESSAGE_WORDS = ['ticket', 'title', 'link'];
export const MESSAGE_WORD = /\{([\p{L}\p{N}_-]+)\}/gu;
const MAX_MESSAGE_CHARS = 2000;
export const ADDRESS_NAME = /^SF_[A-Z0-9_]+_SECRET$/;

type Insert = { after: string; step: Pick<Step, 'id' | 'action'> };
const isMessage = (bindings: Template['bindings'], { action }: Pick<Step, 'action'>): boolean => handlerIn(bindings.actions, action) === MESSAGE_HANDLER;
const hasStage = ({ landing }: Pick<Template, 'landing'>, id: string): boolean => landing?.stages.some((stage) => stage.id === id) === true;

// Where an entry of insert_after goes: a message after the stage merge, the job (every entry that is
// looked up among its steps), or nowhere, with the field of the entry at fault. inJob: the job has a node
// of the name in after, which then decides. A template without landing knows the job alone.
export function insertPlace(workflow: Pick<Template, 'landing' | 'bindings'>, { after, step }: Insert, inJob: boolean): 'landing' | 'job' | Problem {
  const message = isMessage(workflow.bindings, step);
  const stage = !inJob && hasStage(workflow, after);
  if (workflow.landing === undefined || (!message && !stage)) {
    return 'job';
  }
  if (!stage) {
    return { path: ['after'], message: ONLY_AFTER_MERGE };
  }
  return after !== MERGE_STAGE ? { path: ['after'], message: AFTER_JOB } : message ? 'landing' : { path: ['step', 'action'], message: AFTER_JOB };
}

// The entries of the shared settings file's insert_after that only a workspace's own file may hold: a
// message, wherever it is put, and a step after the stage merge. actions: the file's own bindings.
export function sharedInsertProblems(template: Template, inserts: readonly Insert[], actions: Template['bindings']['actions']): Problem[] {
  const bindings = { actions: { ...template.bindings.actions, ...actions } };
  const job = place(template.flow).map(({ node }) => node.id);
  return inserts.flatMap((insert, index) => {
    const named = job.includes(insert.after) || inserts.some((other) => other !== insert && other.step.id === insert.after);
    const outside = template.landing !== undefined && (isMessage(bindings, insert.step) || (insert.after === MERGE_STAGE && !named && hasStage(template, MERGE_STAGE)));
    return outside ? [{ path: ['insert_after', index, 'after'], message: NOT_SHARED }] : [];
  });
}

// The schema's problem at a field of a message (path: the field's, whatever lies under it), in the
// message's own words; the ID and the action are the schema's.
export function messageFieldProblem(problem: Problem, path: Path): Problem {
  const field = String(path.at(-1));
  return field === 'id' || field === 'action' ? problem : { path, message: Object.hasOwn(MESSAGE_FIELDS, field) ? MESSAGE_FIELDS[field]! : OTHER_FIELD };
}

// The problems of the workspace's messages after the merge (landing.steps), each at the field at fault,
// and of what belongs to a message alone in a step of the job: the action, also of a step that is off, and
// the fields to and text.
export function messageProblems(workflow: Template): Problem[] {
  const { bindings, landing } = workflow;
  const nodes = place(workflow.flow);
  const inJob = nodes.flatMap(({ node, path }): Problem[] => (isGroup(node) ? []
    : isMessage(bindings, node) ? [{ path: [...path, 'action'], message: ONLY_AFTER_MERGE, alternatives: [['bindings', 'actions', node.action, 'handler']] }]
      : ['to', 'text'].filter((field) => Object.hasOwn(node, field)).map((field) => ({ path: [...path, field], message: `Only a step with the action message takes ${field}: remove it here.` }))));
  const ids = new Set([...nodes.map(({ node }) => node.id), ...(landing?.stages ?? []).map((stage) => stage.id)]);
  const builtin = (name: string | undefined): boolean => name !== undefined && bindings.executors !== undefined && Object.hasOwn(bindings.executors, name) && bindings.executors[name]!.kind === 'builtin';
  return [...inJob, ...(landing?.steps ?? []).flatMap((step, index) => {
    const problems: Problem[] = [];
    const refuse = (field: string, message: string): void => void problems.push({ path: ['landing', 'steps', index, field], message });
    if (ids.has(step.id)) {
      refuse('id', 'Duplicate node ID.');
    }
    ids.add(step.id);
    if (!builtin(step.executor)) {
      refuse('executor', MESSAGE_FIELDS.executor!);
    } else if (!builtin(bindings.actions?.[step.action]?.executor)) {
      problems.push({ path: ['bindings', 'actions', step.action, 'executor'], message: MESSAGE_FIELDS.executor! });
    }
    if (typeof step.to !== 'string' || !ADDRESS_NAME.test(step.to)) {
      refuse('to', MESSAGE_FIELDS.to!);
    }
    if (typeof step.text !== 'string' || step.text.length === 0 || step.text.length > MAX_MESSAGE_CHARS) {
      refuse('text', MESSAGE_FIELDS.text!);
    } else if ([...step.text.matchAll(MESSAGE_WORD)].some(([, word]) => !MESSAGE_WORDS.includes(word!))) {
      refuse('text', 'text knows {ticket}, {title} and {link} only.');
    }
    Object.keys(step).filter((field) => !['id', 'executor', 'action', 'to', 'text'].includes(field)).forEach((field) => refuse(field, OTHER_FIELD));
    return problems;
  })];
}

// The builtin handlers no hook runs on: the delivery steps (their effects are classic's).
export const HOOKLESS_BUILTINS: readonly string[] = ['commit', 'handover', 'push'];

// The builtin handler no hook runs on because a decision completes it: the last review's triage, whose
// answer settles the step with the request's consumption (src/execution/workflow-last-review-triage.ts).
export const DECIDED_BUILTINS: readonly string[] = ['last_review_triage'];

// The problems of the steps' hooks: every reference a registered hook (bindings.hooks); no hooks on a
// human step, nor on a builtin commit, hand-over or push, nor on the last review's triage (the step's
// action alias resolved through bindings.actions to its handler, and that action's executor through
// bindings.executors to a builtin).
export function hookProblems(workflow: Template): Problem[] {
  const hooks = workflow.bindings.hooks ?? {};
  const executors = workflow.bindings.executors ?? {};
  const actions = workflow.bindings.actions ?? {};
  const problems: Problem[] = [];
  const visit = (node: Node, path: Path): void => {
    if (isGroup(node)) {
      node.children.forEach((child, index) => visit(child, [...path, 'children', index]));
      return;
    }
    const lists: Array<[Path, readonly string[]]> = [[['before'], node.hooks?.before ?? []], [['during', 'started'], node.hooks?.during?.started ?? []], [['after'], node.hooks?.after ?? []]];
    for (const [field, ids] of lists) {
      ids.forEach((id, index) => {
        if (!Object.hasOwn(hooks, id)) {
          problems.push({ path: [...path, 'hooks', ...field, index], message: 'Unknown hook.' });
        }
      });
    }
    if (lists.every(([, ids]) => ids.length === 0)) {
      return;
    }
    const executor = Object.hasOwn(executors, node.executor) ? executors[node.executor]! : undefined;
    const action = Object.hasOwn(actions, node.action) ? actions[node.action]! : undefined;
    const bound = action !== undefined && Object.hasOwn(executors, action.executor) ? executors[action.executor]! : undefined;
    if (executor?.kind === 'human' || bound?.kind === 'human') {
      problems.push({ path: [...path, 'hooks'], message: 'A human step takes no hooks.', alternatives: [[...path, 'executor']] });
    } else if ((executor?.kind === 'builtin' || bound?.kind === 'builtin') && action !== undefined && HOOKLESS_BUILTINS.includes(action.handler)) {
      problems.push({ path: [...path, 'hooks'], message: 'The builtin commit, handover and push take no hooks.', alternatives: [[...path, 'action']] });
    } else if ((executor?.kind === 'builtin' || bound?.kind === 'builtin') && action !== undefined && DECIDED_BUILTINS.includes(action.handler)) {
      problems.push({ path: [...path, 'hooks'], message: 'The builtin last_review_triage takes no hooks: its decision completes it.', alternatives: [[...path, 'action']] });
    }
  };
  visit(workflow.flow, ['flow']);
  return problems;
}
