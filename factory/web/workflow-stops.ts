// workflow-stops.js, the dashboard's script right after goals.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-stops.ts into dist/web/: the job's routes and stops on
// the Workflow page's rail (workflow-planning.js) and in a step's details (workflow-details.js), for
// the selection read and the editor's validated preview alike.
//
// The rail draws only what the flow does by itself: each automatic return (a transition that is no
// command edge, going backward or onto its own node) is a dashed bracket from the row it leaves to
// the row it enters, its words in the row it leaves: "Findings go back to <node>" on findings, "A
// failure goes back to <node>" on failure, "Back to <node>" otherwise, "Repeat <node>" for a node's
// loop onto itself, then "up to N rounds" ("without progress" where the cap counts those alone, "each"
// when shared) or "no round limit". Returns with the same rows, direction, destination, words and cap
// share one bracket. A return between two nodes of one row (a parallel group's, or Fix folded under
// Implement) draws no bracket: its words sit beside the node it leaves. A forward transition and every
// command edge (the user's answer at a stop) stay off the rail. Under each job row that can stop for
// the user, one line: the row's own words (WP_COPY's stops, else "Can stop for you.") and what the user
// can answer there ("You accept, run it again or answer."), from the answers its command edges carry
// and the row's copy.
//
// A step's details (the selected step or card with the groups around it) say, after its settings:
// "By itself", the automatic transitions touching it in the rail's words, a forward one as "On
// <status>: goes on to <row>"; "When it stops for you", the stop cards' reasons (STOPS, stop-words.js)
// of its answered stops; "Your answers", each answer once by its label (src/stops.ts's: Accept and
// prepare MR, Skip at the simplification's offer, Retry, Send; sf simplify for the simplification's
// suggestions) with where it goes. A classic script, loaded in order with defer, sharing the page's
// globals with the others. This file has no import or export on purpose: the compiler keeps it a
// script, so its top-level names stay the page's globals.
'use strict';

// A route's words: "Go to" a row (the planning's loops), a return by the status it leaves on, or
// "Repeat" for a node's loop onto itself; then its cap: "up to N rounds" ("each" for a cap several
// routes share), "no round limit" for an uncapped return or loop, nothing for an uncapped go. stalled:
// a cap that counts only the rounds without progress, "up to N rounds without progress" (wpStalled).
type WpRouteKind = 'go' | 'back' | 'findings' | 'failure' | 'repeat';
const WP_ROUTE_HEADS: Readonly<Record<WpRouteKind, string>> = { go: 'Go to', back: 'Back to', findings: 'Findings go back to', failure: 'A failure goes back to', repeat: 'Repeat' };
function wpRouteText(kind: WpRouteKind, target: string, cap: number | null, shared: boolean, stalled = false): string {
  const head = `${WP_ROUTE_HEADS[kind]} ${target}`;
  if (cap !== null) {
    return `${head}, up to ${cap} round${cap === 1 ? '' : 's'}${stalled ? ' without progress' : ''}${shared ? ' each' : ''}`;
  }
  return kind === 'go' ? head : `${head}, no round limit`;
}

// The rounds a transition may run in the workspace's next job, null without a cap: the cap's number,
// but on the old engine, where the cap names a setting, that setting's own (its limit in job_limits,
// which an older projection lacks).
function wpRounds(shown: WfShown, { cap, resolved_cap: resolved }: WorkflowViewTransition): number | null {
  if (!wpOldEngine() || cap === null || typeof cap === 'number') {
    return resolved;
  }
  const own = Object.values(wpJobLimits(shown) ?? {}).find(({ setting }) => setting === cap.setting)?.value;
  return typeof own === 'number' ? own : resolved;
}

// Whether a transition's cap counts the rounds without progress alone: a return on findings under the
// setting SF_MAX_ITERATIONS, on both engines. A cap that is a number counts every round.
const wpStalled = ({ direction, status, cap }: WorkflowViewTransition): boolean => direction === 'backward' && status === 'findings' && cap !== null && typeof cap === 'object' && cap.setting === 'SF_MAX_ITERATIONS';

// A transition placed: the row it leaves and the row it enters, whether it stays inside one row
// between two nodes (inner), and its words by its projected direction: a node's loop onto itself
// repeats that node, a return names the node it goes to, a forward route the row it enters (the node,
// inside one row). undefined when a node has no row.
function wpRouteOf(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>, edge: WorkflowViewTransition, shared = false):
  { from: number; to: number; inner: boolean; label: string } | undefined {
  const from = anchors.get(edge.from)?.leave;
  const to = anchors.get(edge.to)?.enter;
  if (from === undefined || to === undefined) {
    return undefined;
  }
  const inner = from === to && edge.from !== edge.to;
  const kind: WpRouteKind = edge.from === edge.to ? 'repeat' : edge.direction !== 'backward' ? 'go' : edge.status === 'findings' ? 'findings' : edge.status === 'fail' ? 'failure' : 'back';
  const target = kind === 'go' && !inner ? rows[to]!.name : wpNodeName(shown, edge.to, rows);
  return { from, to, inner, label: wpRouteText(kind, target, wpRounds(shown, edge), shared, wpStalled(edge)) };
}

// A return inside a row: its words beside the node it leaves, the routes it stands for and the token
// of the node it goes to.
type WpInner = { ids: string[]; label: string; token: WpToken };

// The job's automatic returns (no command edge, backward or onto its own node): each a bracket from
// its source's leaving row to its destination's entering row, those with the same rows, direction,
// destination, words and cap sharing one; a return inside a row (wpRouteOf) no bracket but its words
// beside the node it leaves, by that node's ID, shared alike. A route whose node has no row (an empty
// group) is not drawn.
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
// The answers in the stop line's order, each with its words there (an Accept at the
// simplification's offer skips its suggestions).
const WP_ANSWER_ORDER: readonly WpAnswer[] = ['simplify', 'accept', 'retry', 'say'];
const wpAnswerWords = (answer: WpAnswer, stop: string | null): string =>
  (answer === 'simplify' ? 'apply them' : answer === 'accept' ? (stop === 'simplify_offered' ? 'skip them' : 'accept') : answer === 'retry' ? 'run it again' : 'answer');
// Words in a list: "a", "a or b", "a, b or c".
const wpOr = (items: readonly string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`);

// The command edges with an answer that leave one of the nodes.
const wpAnswered = (shown: WfShown, nodes: ReadonlySet<string>): WorkflowViewTransition[] => shown.transitions.filter((edge) => edge.answer != null && nodes.has(edge.from));

// The stop line of a job row, or null where it does not stop for the user: the row's own words for
// a template step or a group (WP_COPY's stops), else "Can stop for you."; then "You <answers>." for
// the answers the row's copy names and those its command edges carry, leaving the row, its cards,
// its branches or its Fix (each node anchored on this row alone).
function wpStopLine(shown: WfShown, rows: readonly WpRow[], anchors: ReadonlyMap<string, WpAnchor>, index: number): string | null {
  const row = rows[index]!;
  const node = shown.nodes.find((item) => item.id === row.id);
  const copy = node !== undefined && (node.type === 'group' || node.origin === 'template') && Object.hasOwn(WP_COPY, row.id) ? WP_COPY[row.id] : undefined;
  const nodes = new Set([...anchors].filter(([, at]) => at.enter === index && at.leave === index).map(([id]) => id));
  const answered = wpAnswered(shown, nodes);
  if (copy?.stops === undefined && answered.length === 0) {
    return null;
  }
  const pairs = [...(copy?.answers ?? []).map((answer) => ({ answer, stop: null })), ...answered.map((edge) => ({ answer: edge.answer!, stop: edge.stop }))];
  const words = [...new Set(WP_ANSWER_ORDER.flatMap((answer) => pairs.filter((pair) => pair.answer === answer).map((pair) => wpAnswerWords(answer, pair.stop))))];
  return `${copy?.stops ?? 'Can stop for you.'}${words.length === 0 ? '' : ` You ${wpOr(words)}.`}`;
}

// The stop line under a row: a small ring in the user's colour and its words.
function wpStopLineOf(text: string): HTMLElement {
  const line = el('p', 'wp-stops');
  const ring = el('span', 'wp-stopring');
  ring.setAttribute('aria-hidden', 'true');
  line.append(ring, document.createTextNode(text));
  return line;
}

// A forward transition's status in the details' words.
const WP_FORWARD: Readonly<Record<WorkflowViewTransition['status'], string>> = { pass: 'On pass', findings: 'On findings', fail: 'On failure', needs_human: 'When it needs you' };

// "By itself": every automatic transition leaving or entering one of the nodes (the selected step
// and the groups around it), in transition order and once each: a return in the rail's words, a
// forward one "On <status>: goes on to <the row it enters>" (the node it goes to inside one row).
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
    const rounds = wpRounds(shown, edge);
    const cap = rounds === null ? '' : `, up to ${rounds} round${rounds === 1 ? '' : 's'}`;
    return [`${drawn.get(edge.id) ?? `${WP_FORWARD[edge.status]}: goes on to ${target}${cap}`}.`];
  });
  return [...new Set(lines)];
}

// "When it stops for you": the stop cards' reasons of the stops the nodes' answers are at, once each
// in transition order.
function wpStopReasons(shown: WfShown, nodes: ReadonlySet<string>): string[] {
  const reasons = wpAnswered(shown, nodes).flatMap((edge) => (edge.stop !== null && Object.hasOwn(STOPS, edge.stop) ? [STOPS[edge.stop as keyof typeof STOPS].reason] : []));
  return [...new Set(reasons)];
}

// The answers' labels on the stop card (src/stops.ts): Skip for an Accept at the simplification's
// offer; sf simplify applies its suggestions.
const WP_ANSWER_LABELS: Readonly<Record<WpAnswer, string>> = { accept: 'Accept and prepare MR', retry: 'Retry', say: 'Send', simplify: 'sf simplify' };

// "Your answers": each answer leaving the nodes once by its label, with where it goes, each place
// once: "goes on to <row>" forward, "goes back to <node>", "runs <node> again" onto its own node ("the
// change goes on as it is" for an Accept); a Send to the Implementer's Implement or Fix "your message
// goes to the Implementer".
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
