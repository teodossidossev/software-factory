// The checks of a whole workflow that its schema cannot express (src/workflow-schema.ts), on a
// document the schema accepted: unique IDs, every reference bound (executors, actions, commands,
// facts, nodes, resumed steps), each step's fields fit for its executor's kind and handler, and
// the flow's graph. Each problem names the document path of the field at fault.
//
// The graph: nodes are numbered in depth-first child order, each with an entry and an exit (after
// its whole subtree). A transition whose destination's entry comes after its source's exit is
// forward; any other (backward, into its own subtree or onto itself) needs a cap, so every cycle
// is capped. A transition between two subtrees of the same parallel group is refused. A step that
// resumes another's session needs that step earlier on every path into it: control passes the
// entry and exit numbers in order, each to the next, and each transition goes from its source's
// exit to its destination's entry, so the resumed step must lie on every path from the flow's
// entry; it must also have no `when`, not be disabled, use the same agent binding and not sit in
// a sibling branch of a parallel group.
import { CLAUDE_EFFORTS, CODEX_EFFORTS, type Group, isGroup, type Node, type Predicate, type Step, type Template } from './workflow-schema.js';

export type Path = readonly (string | number)[];
// A problem at path; alternatives: other paths at fault for the same problem (a duplicate ID's
// earlier occurrences, a field the problem also turns on), which the caller may cite instead.
export type Problem = { path: Path; message: string; alternatives?: Path[] };

export type Placed = { node: Node; path: Path; ancestors: Node[]; entry: number; exit: number };

// Whether a transition from one placed node to another is backward, into the source's own subtree
// or onto itself: the edges that need a cap, and the only ones the evaluator charges.
export const isBackward = (from: Placed, to: Placed): boolean => to.entry <= from.exit;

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

class Checker {
  readonly problems: Problem[] = [];
  readonly #workflow: Template;
  readonly #placed: Placed[];
  readonly #byId = new Map<string, Placed>();
  readonly #steps: Placed[];
  readonly #facts: ReadonlySet<string>;

  constructor(workflow: Template) {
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
    this.#transitions();
    return this.problems;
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
    if (executor === undefined) {
      return;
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
      if (siblingBranches(from, to)) {
        this.#problem(at('to'), 'A transition cannot join two branches of a parallel group.');
      } else if (isBackward(from, to) && transition.cap === undefined) {
        this.#problem(at('cap'), 'A backward or self transition requires a cap.');
      }
    });
  }
}

// The problems of a workflow the schema accepted, in document order of the checks; none when it
// is valid.
export function checkWorkflow(workflow: Template): Problem[] {
  return new Checker(workflow).check();
}
