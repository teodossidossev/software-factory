// workflow-stops.js, job routes and stops on the Workflow rail and in the inspector.
// The rail brackets automatic returns. Returns between distinct nodes on one row get labels alone.
// The inspector also shows forward routes and answers.
'use strict';

type WpRouteKind = 'go' | 'back' | 'findings' | 'failure' | 'repeat';
const WP_ROUTE_HEADS: Readonly<Record<WpRouteKind, string>> = { go: 'Go to', back: 'Back to', findings: 'Findings go back to', failure: 'A failure goes back to', repeat: 'Repeat' };
function wpRouteText(kind: WpRouteKind, target: string, cap: number | null, shared: boolean, stalled = false): string {
  const head = `${WP_ROUTE_HEADS[kind]} ${target}`;
  if (cap !== null) {
    return `${head}, up to ${cap} round${cap === 1 ? '' : 's'}${stalled ? ' without progress' : ''}${shared ? ' each' : ''}`;
  }
  return kind === 'go' ? head : `${head}, no round limit`;
}

// On a review's findings return, SF_MAX_ITERATIONS counts rounds without progress.
// A numeric cap counts every use of its route.
const wpStalled = ({ direction, status, cap }: WorkflowViewTransition): boolean => direction === 'backward' && status === 'findings' && cap !== null && typeof cap === 'object' && cap.setting === 'SF_MAX_ITERATIONS';

// Use the source’s last row and the destination’s first row.
// An edge between distinct nodes on one row is an inner route. Keep self-edges as loops.
function wpRouteOf(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>, edge: WorkflowViewTransition, shared = false):
  { from: number; to: number; inner: boolean; label: string } | undefined {
  const from = anchors.get(edge.from)?.leave;
  const to = anchors.get(edge.to)?.enter;
  // A sequential group with no displayed children has no row for its routes.
  if (from === undefined || to === undefined) {
    return undefined;
  }
  const inner = from === to && edge.from !== edge.to;
  const kind: WpRouteKind = edge.from === edge.to ? 'repeat' : edge.direction !== 'backward' ? 'go' : edge.status === 'findings' ? 'findings' : edge.status === 'fail' ? 'failure' : 'back';
  const target = kind === 'go' && !inner ? rows[to]!.name : wpNodeName(shown, edge.to, rows);
  return { from, to, inner, label: wpRouteText(kind, target, edge.resolved_cap, shared, wpStalled(edge)) };
}

type WpInner = { ids: string[]; label: string; token: WpToken };

// Merge returns only when their rows, direction, destination and label match.
// For returns inside a row, also match the source so each label stays beside its node.
function wpJobRoutes(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>): { brackets: WpBracket[]; inner: Map<string, WpInner[]> } {
  const shared = new Map<string, { edge: WorkflowViewTransition; ids: string[]; inner: boolean }>();
  for (const edge of shown.transitions) {
    const route = edge.command === true || edge.direction === 'forward' ? undefined : wpRouteOf(shown, rows, anchors, edge);
    if (route === undefined) {
      continue;
    }
    const key = [route.inner ? `inner|${edge.from}` : 'row', route.from, route.to, edge.direction, edge.to, route.label].join('|');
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
      inner.set(edge.from, [...(inner.get(edge.from) ?? []), { ids, label: route.label, token }]);
    } else {
      brackets.push({ from: route.from, to: route.to, ids, label: route.label, token: rows[route.to]!.actors[0]?.token ?? 'other', lane: 0 });
    }
  }
  return { brackets, inner };
}

type WpAnswer = NonNullable<WorkflowViewTransition['answer']>;
const WP_ANSWER_ORDER: readonly WpAnswer[] = ['simplify', 'accept', 'retry', 'say'];
const wpAnswerWords = (answer: WpAnswer, stop: string | null): string =>
  (answer === 'simplify' ? 'apply them' : answer === 'accept' ? (stop === 'simplify_offered' ? 'skip them' : 'accept') : answer === 'retry' ? 'run it again' : 'answer');
const wpOr = (items: readonly string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`);

const wpAnswered = (shown: WfShown, nodes: ReadonlySet<string>): WorkflowViewTransition[] => shown.transitions.filter((edge) => edge.answer != null && nodes.has(edge.from));

// Include answers from nodes anchored entirely on this row, such as a folded Fix.
// Template copy can also supply answers that the projection omits.
function wpStopLine(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>, index: number): string | null {
  const row = rows[index]!;
  const node = shown.nodes.find((item) => item.id === row.id);
  const copy = node !== undefined && (node.type === 'group' || (node.origin === 'template' && !wpOwnStep(node))) && Object.hasOwn(WP_COPY, row.id) ? WP_COPY[row.id] : undefined;
  const nodes = new Set([...anchors].filter(([, at]) => at.enter === index && at.leave === index).map(([id]) => id));
  const answered = wpAnswered(shown, nodes);
  if (copy?.stops === undefined && answered.length === 0) {
    return null;
  }
  const pairs = [...(copy?.answers ?? []).map((answer) => ({ answer, stop: null })), ...answered.map((edge) => ({ answer: edge.answer!, stop: edge.stop }))];
  const words = [...new Set(WP_ANSWER_ORDER.flatMap((answer) => pairs.filter((pair) => pair.answer === answer).map((pair) => wpAnswerWords(answer, pair.stop))))];
  return `${copy?.stops ?? 'Can stop for you.'}${words.length === 0 ? '' : ` You ${wpOr(words)}.`}`;
}

function wpStopLineOf(text: string): HTMLElement {
  const line = el('p', 'wp-stops');
  const ring = el('span', 'wp-stopring');
  ring.setAttribute('aria-hidden', 'true');
  line.append(ring, document.createTextNode(text));
  return line;
}

const WP_FORWARD: Readonly<Record<WorkflowViewTransition['status'], string>> = { pass: 'On pass', findings: 'On findings', fail: 'On failure', needs_human: 'When it needs you' };

// Reuse the rail’s labels for drawn returns so grouped routes have the same wording.
function wpByItself(shown: WfShown, nodes: ReadonlySet<string>): string[] {
  const { rows, anchors } = wpJobRows(shown);
  const { brackets, inner } = wpJobRoutes(shown, rows, anchors);
  const drawn = new Map<string, string>();
  for (const route of [...brackets, ...[...inner.values()].flat()]) {
    route.ids.forEach((id) => drawn.set(id, route.label));
  }
  const lines = shown.transitions.filter((edge) => edge.command !== true && (nodes.has(edge.from) || nodes.has(edge.to))).flatMap((edge) => {
    const route = wpRouteOf(shown, rows, anchors, edge);
    if (route === undefined) {
      return [];
    }
    const target = route.inner ? wpNodeName(shown, edge.to, rows) : rows[route.to]!.name;
    const rounds = edge.resolved_cap;
    const cap = rounds === null ? '' : `, up to ${rounds} round${rounds === 1 ? '' : 's'}`;
    return [`${drawn.get(edge.id) ?? `${WP_FORWARD[edge.status]}: goes on to ${target}${cap}`}.`];
  });
  return [...new Set(lines)];
}

function wpStopReasons(shown: WfShown, nodes: ReadonlySet<string>): string[] {
  const reasons = wpAnswered(shown, nodes).flatMap((edge) => (edge.stop !== null && Object.hasOwn(STOPS, edge.stop) ? [STOPS[edge.stop as keyof typeof STOPS].reason] : []));
  return [...new Set(reasons)];
}

// Match the default stop actions in src/stops.ts. For simplify, name the CLI command.
const WP_ANSWER_LABELS: Readonly<Record<WpAnswer, string>> = { accept: 'Accept and prepare MR', retry: 'Retry', say: 'Send', simplify: 'sf simplify' };

function wpYourAnswers(shown: WfShown, nodes: ReadonlySet<string>): Array<[string, string]> {
  const { rows, anchors } = wpJobRows(shown);
  const answers = new Map<string, string[]>();
  for (const edge of wpAnswered(shown, nodes)) {
    const route = wpRouteOf(shown, rows, anchors, edge);
    if (route === undefined) {
      continue;
    }
    const answer = edge.answer!;
    const label = answer === 'accept' && edge.stop === 'simplify_offered' ? 'Skip' : WP_ANSWER_LABELS[answer];
    const target = shown.nodes.find((node) => node.id === edge.to);
    const name = wpNodeName(shown, edge.to, rows);
    const implementer = target?.type === 'step' && (target.action_handler === 'implement' || target.action_handler === 'fix');
    const words = answer === 'say' && implementer ? 'your message goes to the Implementer'
      : edge.from === edge.to ? (answer === 'accept' ? 'the change goes on as it is' : `runs ${name} again`)
        : edge.direction === 'backward' ? `goes back to ${name}` : `goes on to ${route.inner ? name : rows[route.to]!.name}`;
    answers.set(label, [...new Set([...(answers.get(label) ?? []), words])]);
  }
  return [...answers].map(([label, words]) => [label, `${wpOr(words)}.`]);
}
