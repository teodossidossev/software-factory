// Check workflow bindings and graph constraints after schema validation.
// Every cycle needs a capped edge or a user's command. Only command edges may say cap: null.
import { mrFormProblems } from './mr-form.js';
import { ONLY_CLAUDE_FILES, ONLY_OWN_WRITER_FILES, sessionFileProblems } from './own-files.js';
import { codexReads, stepExecutor, takesModel } from './workflow-agent.js';
import { evaluatePredicate } from './workflow-conditions.js';
import { asksByFailure, commandFileProblems, placeProblem, type Reader, readerEdgeProblems, readerProblems, readersAfter, type ReadersAfter, readersBefore, rowProblems, unboundAction } from './workflow-readers.js';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, goesToFix, type Group, isGroup, isOwnHandler, type Node, OWN_COMMAND_HANDLER, OWN_JUDGE_ONLY, OWN_QUESTION_HANDLER, OWN_STEP_HANDLER, plainShell, type Predicate, SKILL_STEPS, type Status, type Step, type Template } from './workflow-schema.js';

export { isCodex } from './workflow-agent.js';
export type Path = readonly (string | number)[];
// Alternatives let diagnostics cite an overlay field that caused the same problem. byInsert says that
// the place of the step is at fault, so where an entry of insert_after put it there, that entry is cited.
export type Problem = { path: Path; message: string; alternatives?: Path[]; byInsert?: true };

export type Placed = { node: Node; path: Path; ancestors: Node[]; entry: number; exit: number };

// Edges into the source subtree count as backward, including self edges.
export const isBackward = (from: Placed, to: Placed): boolean => to.entry <= from.exit;

export const COMMAND_KINDS = ['say', 'fix', 'clean', 'review', 'accept', 'settle', 'simplify', 'retry'] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];
export const COMMAND_FACTS: Readonly<Record<CommandKind, string>> = Object.freeze(Object.fromEntries(COMMAND_KINDS.map((kind) => [kind, `command_${kind}`])) as Record<CommandKind, string>);
export const COMMAND_FACT_SET: ReadonlySet<string> = new Set(Object.values(COMMAND_FACTS));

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

export const isCommandTransition = (transition: { when?: Predicate }, kind?: CommandKind): boolean =>
  transition.when !== undefined && readsFact(transition.when, kind === undefined ? COMMAND_FACT_SET : new Set([COMMAND_FACTS[kind]]));

// The newest bound result from an implement or fix handler tells Say where to return.
export const OWNERSHIP_FACTS = { implement: 'owns_implement', fix: 'owns_fix' } as const;
type Owner = keyof typeof OWNERSHIP_FACTS;
const OWNERS: readonly Owner[] = ['implement', 'fix'];
type StockTransition = { id: string; from: { node: string; status: Status }; to: string; when: Predicate; cap: null };

// Rows follow classic.yaml. Each lists the ID, source node, status, required facts and destination.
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
  // These Say routes cover Commit conflicts where the worktree could not move onto the target.
  ...OWNERS.map((owner) => [`say_mr_conflict_${owner}`, 'commit', 'needs_human', ['command_say', 'mr_conflict', OWNERSHIP_FACTS[owner]], owner] as const),
];

export const STOCK_EDGES: readonly StockTransition[] = STOCK_ROWS.map(([id, node, status, facts, to]) => ({ id, from: { node, status }, to, when: { all: facts.map((fact) => ({ fact, equals: true })) }, cap: null }));

const sortedJson = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) => (inner !== null && typeof inner === 'object' && !Array.isArray(inner)
  ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner));

// Only the classic template has stock edges. Each must match its classic.yaml row exactly.
export function isStockTransition(templateId: string, transition: object & { id?: unknown }): boolean {
  const stock = templateId === 'classic' ? STOCK_EDGES.find((each) => each.id === transition.id) : undefined;
  return stock !== undefined && sortedJson(stock) === sortedJson(transition);
}

// The ancestors include the node itself. Each subtree occupies its entry-to-exit interval.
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

function siblingBranches(a: Placed, b: Placed): boolean {
  let common: Node | undefined;
  for (let index = 0; index < Math.min(a.ancestors.length, b.ancestors.length) && a.ancestors[index] === b.ancestors[index]; index += 1) {
    common = a.ancestors[index];
  }
  return common !== undefined && isGroup(common) && common.kind === 'parallel' && common !== a.node && common !== b.node;
}

export const SKILL_HANDLERS: readonly string[] = ['claude', 'codex'];

// Return true for a skill list supplied in settings or a Task to check its names and executor.
// Skip uninstalled template skills at launch. Drop template lists that no launch reads.
export type ByPerson = (path: Path) => boolean;
const everyList: ByPerson = () => true;

export const UNCAPPED = 'Only a command edge may be uncapped (cap: null).';
export const CAP_REQUIRED = 'A backward or self transition requires a cap.';
const ONLY_READERS = 'Write executor: claude or executor: codex for a skill step.';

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
  readonly #own: boolean;

  constructor(workflow: Template, registered: ReadonlySet<string> | undefined, skillRules: boolean, byPerson: ByPerson, own: boolean) {
    this.#own = own;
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
          this.#problem(['bindings', 'commands', name, 'baseline'], 'Only an e2e command step runs a command with a baseline.', [[...placed.path, 'action'], [...placed.path, 'command']]);
        }
      }
    }
  }

  // A launch selects skills by handler, so parallel siblings with that handler share one list.
  // A missing list counts as empty.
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
          this.#problem([...placed.path, 'children', index, 'skills'], 'Parallel steps of one handler take the same skills.', [[...placed.path, 'children', seen.index, 'skills'], ...[index, seen.index].map((at): Path => [...placed.path, 'children', at, 'action'])]);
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
    const { bindings } = this.#workflow;
    for (const [name, action] of Object.entries(bindings.actions ?? {})) {
      const executor = stepExecutor(bindings, { executor: action.executor, action: name });
      if (executor === undefined) {
        this.#problem(['bindings', 'actions', name, 'executor'], 'Unknown executor.');
      } else if (executor.kind !== 'agent' && action.settings !== undefined && Object.hasOwn(action.settings, 'effort')) {
        this.#problem(['bindings', 'actions', name, 'settings', 'effort'], 'Only agent actions take an effort.', [['bindings', 'actions', name, 'executor'], ['bindings', 'executors', action.executor, 'kind']]);
      }
    }
  }

  #step(placed: Placed): void {
    const step = placed.node as Step;
    const at = (field: string): Path => [...placed.path, field];
    const byExecutor = [at('executor'), ['bindings', 'executors', step.executor, 'kind']];
    const { actions = {}, commands = {} } = this.#workflow.bindings;
    const executor = stepExecutor(this.#workflow.bindings, step);
    const action = Object.hasOwn(actions, step.action) ? actions[step.action] : undefined;
    // The action of a step that Codex reads may keep its binding to Claude.
    const codexSkill = codexReads(this.#workflow.bindings, step);
    if (codexSkill && step.files !== undefined) {
      this.#problem(at('executor'), ONLY_CLAUDE_FILES, [['bindings', 'executors', step.executor, 'handler']]);
    } else if (executor === undefined) {
      this.#problem(at('executor'), action?.handler === OWN_STEP_HANDLER ? ONLY_READERS : 'Unknown executor.');
    }
    if (action === undefined) {
      this.#problem(at('action'), unboundAction(step.action));
    } else if (executor !== undefined && !codexSkill && action.executor !== step.executor) {
      this.#problem(at('action'), 'The action is bound to another executor.', [at('executor'), ['bindings', 'actions', step.action, 'executor']]);
    }
    if (step.when !== undefined && !this.#own) {
      this.#predicate(step.when, at('when'));
    }
    if (step.enabled === false && step.optional !== true) {
      this.#problem(at('enabled'), 'Only an optional step can be disabled.');
    }
    const listed = (step.skills ?? []).length > 0 && this.#byPerson(at('skills')) ? step.skills! : [];
    listed.forEach((skill, index) => {
      if (this.#registered !== undefined && !this.#registered.has(skill)) {
        this.#problem(this.#own ? [...at('skills'), index] : at('skills'), notInstalled(index));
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
      // The findings of a reader after Implement decide whether a transition leads from it to Fix.
      this.#problem(at, 'The resumed step does not run earlier on every path into this step.', readersAfter(this.#workflow).readers.map(({ path }) => [...path, 'findings']));
    }
  }

  // Walk entry and exit points in order. Transitions jump from an exit to an entry.
  // Block the resumed step's entry and check whether the target is reachable without it.
  // A step's exit is reachable only from its own entry.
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
      if (this.#own) {
        return;
      }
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
        this.#problem(at('cap'), UNCAPPED, [at('when')]);
      } else if (isBackward(from, to) && transition.cap === undefined) {
        this.#problem(at('cap'), command ? 'A backward or self transition requires a cap (a command edge may say cap: null).' : CAP_REQUIRED);
      }
    });
  }
}

// Omit registered to skip checking installed names. By default, every list counts as user-written.
// With skillRules off, skip executor and parallel-list restrictions for saved pinless snapshots.
// With own on, for a workspace's own workflow, leave conditions and edges to workflow-own.ts and
// cite an uninstalled skill at its place in the list.
export function checkWorkflow(workflow: Template, registered?: ReadonlySet<string>, skillRules = true, byPerson: ByPerson = everyList, own = false): Problem[] {
  return new Checker(workflow, registered, skillRules, byPerson, own).check();
}

// Report the skill's one-based position to avoid exposing its name.
const notInstalled = (index: number): string => `Skill ${index + 1} is not installed (sf skills lists the installed ones).`;

export function planningSkillProblems(workflow: Template, registered?: ReadonlySet<string>, byPerson: ByPerson = everyList): Problem[] {
  const { stages = [], steps = [] } = workflow.planning ?? {};
  const lists: Array<[Path, readonly string[] | undefined]> = [
    ...stages.flatMap((stage, at): Array<[Path, readonly string[] | undefined]> => [
      [['planning', 'stages', at, 'claude', 'skills'], stage.claude?.skills], [['planning', 'stages', at, 'codex', 'skills'], stage.codex?.skills], [['planning', 'stages', at, 'skills'], stage.skills],
    ]),
    ...steps.map((step, at): [Path, readonly string[] | undefined] => [['planning', 'steps', at, 'skills'], step.skills]),
  ];
  return registered === undefined ? [] : lists.flatMap(([path, names = []]) => (
    names.length === 0 || !byPerson(path) ? [] : names.flatMap((name, index) => (registered.has(name) ? [] : [{ path, message: notInstalled(index) }]))));
}

export const handlerIn = (bindings: Readonly<Record<string, { handler: string }>> | undefined, name: string): string | undefined => (bindings !== undefined && Object.hasOwn(bindings, name) ? bindings[name]!.handler : undefined);

export function takesSkills({ bindings }: Pick<Template, 'bindings'>, step: Step): boolean {
  const executor = stepExecutor(bindings, step);
  return executor?.kind === 'agent' && SKILL_HANDLERS.includes(executor.handler) && (SKILL_STEPS as readonly unknown[]).includes(handlerIn(bindings.actions, step.action));
}

export function skillProblems(workflow: Template, byPerson: ByPerson = everyList): Problem[] {
  return place(workflow.flow).flatMap(({ node, path }) => (isGroup(node) || (node.skills ?? []).length === 0
    || !SKILL_HANDLERS.includes(handlerIn(workflow.bindings.executors, node.executor) ?? '') || takesSkills(workflow, node) || !byPerson([...path, 'skills'])
    ? [] : [{ path: [...path, 'skills'], message: 'This step\'s launch takes no skills.' }]));
}

export function dropUnusedLists(workflow: Template, byPerson: ByPerson): void {
  for (const { node, path } of place(workflow.flow)) {
    if (!isGroup(node) && node.skills !== undefined && !takesSkills(workflow, node) && !byPerson([...path, 'skills'])) {
      delete node.skills;
    }
  }
}

export function runOnProblems(workflow: Template): Problem[] {
  return Object.entries(workflow.bindings.actions ?? {}).flatMap(([name, { handler, settings }]) => (
    settings === undefined || !Object.hasOwn(settings, 'run_on') ? [] : runOnProblem(name, handler, settings.run_on) ?? []));
}

// Accept raw YAML fields. The schema handles a missing handler.
export function runOnProblem(name: string | number, handler: unknown, runOn: unknown): Problem | undefined {
  const action: Path = ['bindings', 'actions', name];
  const path: Path = [...action, 'settings', 'run_on'];
  if (handler !== undefined && handler !== 'tests') {
    return { path, message: 'Only the action with the handler tests takes run_on.', alternatives: [[...action, 'handler']] };
  }
  return runOn === 'here' || runOn === 'github' ? undefined : { path, message: 'Expected "here" or "github".' };
}

// Parallel siblings with the same handler need one model because launches cannot tell them apart.
// Absent and null models compare equal.
export function modelProblems(workflow: Template): Problem[] {
  const { actions = {} } = workflow.bindings;
  const problems: Problem[] = [];
  const actionOf = (step: Step): (typeof actions)[string] | undefined => (Object.hasOwn(actions, step.action) ? actions[step.action] : undefined);
  for (const { node, path } of place(workflow.flow)) {
    if (!isGroup(node)) {
      const executor = stepExecutor(workflow.bindings, node);
      if (typeof node.model === 'string' && executor?.kind === 'agent' && !takesModel(executor, actionOf(node))) {
        problems.push({ path: [...path, 'model'], message: 'This step\'s launch takes no model.' });
      }
      continue;
    }
    const byHandler = new Map<string, Array<{ model: Step['model']; path: Path; action: Path }>>();
    for (const [index, child] of (node.kind === 'parallel' ? node.children : []).entries()) {
      const handler = isGroup(child) ? undefined : actionOf(child)?.handler;
      if (!isGroup(child) && handler !== undefined) {
        const at = (field: string): Path => [...path, 'children', index, field];
        byHandler.set(handler, [...(byHandler.get(handler) ?? []), { model: child.model, path: at('model'), action: at('action') }]);
      }
    }
    for (const steps of byHandler.values()) {
      const differs = (step: { model: Step['model'] }): boolean => (step.model ?? null) !== (steps[0]!.model ?? null);
      if (!steps.some(differs)) {
        continue;
      }
      // Cite only model fields with a source location. The action of any of the steps can be what gives
      // them one handler.
      const written = steps.filter((step) => step.model !== undefined);
      const [cited, ...alternatives] = [...written.filter(differs), ...written.filter((step) => !differs(step))].map((step) => step.path);
      problems.push({ path: cited!, message: 'Parallel steps of one handler take the same model.', alternatives: [...alternatives, ...steps.map((step) => step.action)] });
    }
  }
  return problems;
}

const handlerOf = ({ bindings: { actions = {} } }: Pick<Template, 'bindings'>, node: Node | undefined): string | undefined => (
  node === undefined || isGroup(node) || !Object.hasOwn(actions, node.action) ? undefined : actions[node.action]!.handler
);

// The check of the reviews at Start, the costs and the pages know the factory's agent steps by these
// IDs. design_review takes no skills, so SKILL_STEPS does not list it.
const AGENT_STEPS: ReadonlySet<string> = new Set([...SKILL_STEPS.filter((id) => id !== OWN_STEP_HANDLER), 'design_review']);

// Whether every step is the workspace's own, in sequential groups that each have a child. Only the
// structure counts: a step that is off or skipped is one of them too.
export function ownSequence({ flow, bindings }: Pick<Template, 'flow' | 'bindings'>): boolean {
  const own = (node: Node): boolean => (isGroup(node)
    ? node.kind === 'sequential' && node.children.length > 0 && node.children.every(own)
    : isOwnHandler(handlerIn(bindings.actions, node.action)));
  return own(flow);
}

// The longest delay that a timer takes.
const MAX_COMMAND_MS = 2 ** 31 - 1;
const MAX_QUESTION_CHARS = 500;
const QUESTION_FIELDS: ReadonlySet<string> = new Set(['id', 'action', 'executor', 'text', 'choose', 'when', 'optional', 'enabled']);

function executorKindProblems({ executors = {}, actions = {} }: Template['bindings'], { action, executor }: Step, kind: 'command' | 'builtin', path: Path): Problem[] {
  // The step can name another executor than its action is bound to. Only the fields that name one of a
  // wrong kind, and that kind, are alternatives: a settings file may also set one that is right.
  const named: Array<[string, Path]> = [[executor, [...path, 'executor']], ...(Object.hasOwn(actions, action) ? [[actions[action]!.executor, ['bindings', 'actions', action, 'executor']] satisfies [string, Path]] : [])];
  const wrong = named.filter(([name]) => Object.hasOwn(executors, name) && executors[name]!.kind !== kind);
  return wrong.length === 0 ? [] : [{
    path: [...path, 'action'], message: `Bind the action ${action} to an executor of the kind ${kind}.`,
    alternatives: [...wrong.map(([, at]) => at), ...wrong.map(([name]): Path => ['bindings', 'executors', name, 'kind'])],
  }];
}

// The binding, the listed command and the values that a step with the handler run may have. What
// such a step takes under no value is refused in ownStepProblems.
export function commandProblems(bindings: Template['bindings'], step: Step, path: Path): Problem[] {
  const { command, lock, ports, skills, timeout_ms: limit } = step;
  const { commands = {} } = bindings;
  const listed = command !== undefined && Object.hasOwn(commands, command) && plainShell(bindings, command) === undefined ? commands[command] : undefined;
  const none = (field: string): Problem => ({ path: [...path, field], message: `Remove ${field}. A step with the action run takes none.` });
  return [
    ...executorKindProblems(bindings, step, 'command', path),
    ...(listed === undefined ? [] : [{ path: ['bindings', 'commands', command!, 'setting' in listed ? 'setting' : 'credentials'], message: 'A step with the action run takes a shell command without credentials.', alternatives: [[...path, 'command']] }]),
    ...((lock ?? null) === null ? [] : [none('lock')]),
    ...((ports ?? []).length === 0 ? [] : [none('ports')]),
    ...((skills ?? []).length === 0 ? [] : [none('skills')]),
    ...((limit ?? 0) <= MAX_COMMAND_MS ? [] : [{ path: [...path, 'timeout_ms'], message: `Write at most ${MAX_COMMAND_MS}, which is 24 days.` }]),
  ];
}

export function questionProblems(bindings: Template['bindings'], step: Step, path: Path): Problem[] {
  const { text } = step;
  return [
    ...executorKindProblems(bindings, step, 'builtin', path),
    ...(typeof text === 'string' && text.trim() !== '' && text.length <= MAX_QUESTION_CHARS ? []
      : [{ path: [...path, 'text'], message: `Write the question in text, in at most ${MAX_QUESTION_CHARS} characters.`, alternatives: [[...path, 'action']] }]),
  ];
}

// The step whose drafts a question offers has finished before it, so it stands earlier in the flow. A step
// that is off stands there too: the question is a plain one then.
function choiceProblems(workflow: Template, step: Step, placed: Placed, nodes: readonly Placed[]): Problem[] {
  if (step.choose === undefined) {
    return [];
  }
  const path = [...placed.path, 'choose'];
  if (handlerOf(workflow, step) !== OWN_QUESTION_HANDLER) {
    return [{ path, message: 'Only a step with the action ask takes choose.', alternatives: [[...placed.path, 'action'], ['bindings', 'actions', step.action, 'handler']] }];
  }
  const source = nodes.find(({ node }) => node.id === step.choose);
  if (source !== undefined && source.entry < placed.entry && handlerOf(workflow, source.node) === OWN_STEP_HANDLER) {
    return [];
  }
  const alternatives: Path[] = source === undefined ? [] : [[...source.path, 'id'], ...(isGroup(source.node) ? [] : [[...source.path, 'action'], ['bindings', 'actions', source.node.action, 'handler']])];
  return [{ path, message: 'Name an earlier step with the action skill.', alternatives }];
}

const NOT_ON_OWN_STEP = {
  session: 'it always runs in a session of its own',
  hooks: 'put them on the implement step',
  principles: 'write them into a skill the step names',
  escalate: 'set the effort it needs in effort',
  budget: 'set the run\'s limits instead',
  floor: 'it does not count as a review of the quality floor',
} as const satisfies Partial<Record<keyof Step, string>>;

export function ownStepProblems(workflow: Template): Problem[] {
  const after = readersAfter(workflow);
  const standing = new Map(after.readers.map((reader) => [reader.step, reader]));
  // rowProblems says of these where they belong.
  const placedByRow = new Set(after.row ? after.apart.filter((reader) => !asksByFailure(reader)).map(({ step }) => step) : []);
  const sequence = ownSequence(workflow);
  const readers = new Map(readersBefore(workflow).map((reader) => [reader.step, reader]));
  const ended = [...readers.keys(), ...standing.keys()].filter((step) => handlerOf(workflow, step) === OWN_STEP_HANDLER).map(({ id }) => id);
  const nodes = place(workflow.flow);
  return [...readerEdgeProblems(workflow), ...rowProblems(workflow), ...nodes.flatMap((placed): Problem[] => {
    const step = placed.node;
    if (isGroup(step)) {
      return [];
    }
    const at = (field: string): Path => [...placed.path, field];
    const byAction: Path[] = [at('action'), ['bindings', 'actions', step.action, 'handler']];
    const handler = handlerOf(workflow, step);
    const problems: Problem[] = [
      ...mrFormProblems(step, handler === 'mr_text').map(({ field, message }) => ({ path: at(field), message, alternatives: byAction })),
      ...choiceProblems(workflow, step, placed, nodes),
    ];
    if (step.files !== undefined && handler === OWN_STEP_HANDLER) {
      problems.push(...sessionFileProblems(step.files, sequence).map(({ at: entry, message }) => ({ path: [...at('files'), ...entry], message, alternatives: byAction })));
    } else if (step.files !== undefined && handler !== OWN_COMMAND_HANDLER) {
      problems.push({ path: at('files'), message: ONLY_OWN_WRITER_FILES, alternatives: byAction });
    }
    const reader = readers.get(step);
    const behind = standing.get(step);
    if ((sequence || reader !== undefined || (behind !== undefined && asksByFailure(behind))) && AGENT_STEPS.has(step.id)) {
      problems.push({ path: at('id'), message: `The factory has a step of its own with the ID ${step.id}. Give this step another ID.` });
    }
    problems.push(...(reader !== undefined ? readerProblems(reader) : behind !== undefined ? commandFileProblems(behind) : []));
    const misplaced = sequence || behind !== undefined || placedByRow.has(step) || reader !== undefined || !isOwnHandler(handler) ? undefined : placeProblem(workflow, { step, path: placed.path });
    if (handler === OWN_COMMAND_HANDLER) {
      problems.push(...(misplaced === undefined ? [] : [misplaced]),
        ...commandProblems(workflow.bindings, step, placed.path),
        ...Object.keys(NOT_ON_OWN_STEP).filter((field) => Object.hasOwn(step, field)).map((field) => ({ path: at(field), message: `A step with the action run takes no ${field}.`, alternatives: byAction })));
    }
    if (handler === OWN_QUESTION_HANDLER) {
      problems.push(...(misplaced === undefined ? [] : [misplaced]),
        ...questionProblems(workflow.bindings, step, placed.path),
        // files has its own sentence above.
        ...Object.keys(step).filter((field) => field !== 'files' && !QUESTION_FIELDS.has(field)).map((field) => ({ path: at(field), message: `A step with the action ask takes no ${field}.`, alternatives: byAction })));
    }
    if (handler !== OWN_STEP_HANDLER) {
      problems.push(...(behind === undefined ? [] : fixProblems(workflow, behind, at, after)));
      const resumed = typeof step.session === 'object' && ended.includes(step.session.resume) ? step.session.resume : undefined;
      return [
        ...problems,
        ...(step.findings === undefined ? [] : [{ path: at('findings'), message: 'Only a step with the action skill takes findings: remove it here.', alternatives: byAction }]),
        ...(resumed !== undefined ? [{ path: [...at('session'), 'resume'], message: `No step goes on in the session of ${resumed}, which ends with that step: resume implement instead.` }] : []),
      ];
    }
    if (reader === undefined && !sequence && step.findings === 'fail') {
      // A field that puts the step in the wrong place can be at fault for this too.
      problems.push({ path: at('findings'), message: OWN_JUDGE_ONLY.job, ...(misplaced?.alternatives === undefined ? {} : { alternatives: misplaced.alternatives }) });
    }
    if ((step.skills ?? []).length === 0) {
      problems.push({ path: at('skills'), message: 'A step with the action skill needs at least one skill: name it in skills, for example skills: [human-review].', alternatives: [at('action')] });
    }
    if (misplaced !== undefined) {
      problems.push(misplaced);
    }
    const executor = stepExecutor(workflow.bindings, step);
    if (executor !== undefined && (executor.kind !== 'agent' || !SKILL_HANDLERS.includes(executor.handler))) {
      problems.push({ path: at('executor'), message: ONLY_READERS, alternatives: [['bindings', 'executors', step.executor, 'handler'], ['bindings', 'executors', step.executor, 'kind'], at('action')] });
    }
    for (const [field, instead] of Object.entries(NOT_ON_OWN_STEP)) {
      if (Object.hasOwn(step, field)) {
        problems.push({ path: at(field), message: `A step with the action skill takes no ${field}: ${instead}.`, alternatives: [at('action')] });
      }
    }
    return behind !== undefined ? [...problems, ...fixProblems(workflow, behind, at, after)] : problems;
  })];
}

// What the Fix behind a step takes from it, beside a message at its stop.
const givesFix = ({ step, handler }: Reader): string => (handler === OWN_COMMAND_HANDLER ? 'its failure and for ' : handler === OWN_QUESTION_HANDLER ? 'a No and for ' : goesToFix(step) ? 'its findings and for ' : '');

// Fix must be eligible with only fix_due set to true so it can take what a step asks for or a message.
// After Implement and all steps of the row that are on pass, Fix must be ruled out so review can follow.
function fixProblems(workflow: Template, reader: Reader, at: (field: string) => Path, { implement, readers }: ReadersAfter): Problem[] {
  const { step } = reader;
  const nodes = place(workflow.flow);
  const fix = nodes.find(({ node }) => node.id === 'fix');
  if (step.enabled === false || fix === undefined || isGroup(fix.node)) {
    return [];
  }
  const { when } = fix.node;
  const needs = `The step ${step.id} needs the step fix for ${givesFix(reader)}a message when it failed`;
  const problems: Problem[] = [];
  if (handlerOf(workflow, fix.node) !== 'fix') {
    problems.push({ path: [...fix.path, 'action'], message: `${needs}, so that step must have the action fix: write action: fix.`, alternatives: [['bindings', 'actions', fix.node.action, 'handler'], at('action'), at('enabled')] });
  }
  const passed = { status: 'pass', findings: [] } as const;
  const results = Object.fromEntries([implement!, ...readers.filter((reader) => reader.step.enabled !== false).map((reader) => reader.step.id)].map((id) => [id, passed]));
  const onPass = when === undefined || evaluatePredicate(when, { facts: { fix_due: false, simplify_due: false }, results });
  if (when !== undefined && evaluatePredicate(when, { facts: { fix_due: true }, results: {} }) !== true) {
    problems.push({ path: [...fix.path, 'when'], message: `${needs}, but this condition can skip it: write when: {fact: fix_due, equals: true}.`, alternatives: [at('action'), at('enabled')] });
  } else if (onPass !== false) {
    problems.push({ path: [...fix.path, 'when'], message: `When the step ${step.id} asks for no change, the reviews follow, but the step fix could start instead: write when: {fact: fix_due, equals: true}.`, alternatives: [at('action'), at('enabled')] });
  }
  return problems;
}

export const HOOKLESS_BUILTINS: readonly string[] = ['commit', 'handover', 'push'];

// Consuming a triage answer completes the step, bypassing hook execution.
export const DECIDED_BUILTINS: readonly string[] = ['last_review_triage'];

// Check resolved bindings so action aliases cannot bypass hook restrictions.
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
