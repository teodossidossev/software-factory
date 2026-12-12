// workflow-graph.js, the dashboard's script right after goals.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-graph.ts into dist/web/: the Workflow page's graph
// (workflow-view.js draws the rest). One top-down SVG of a workflow's flow: a sequential group's
// children one below the other, joined by its declared order (plain arrows); a parallel group's
// children side by side between its fork bar and its join bar (all pass); every group but the
// flow's own in a labelled frame. A step's box names its ID and its executor and action; a
// conditional step is marked "if", an optional one "optional", a disabled one stays in place,
// greyed and marked "disabled". The explicit transitions run on lanes right of the flow, from the
// source's right edge to the destination's, out of a parallel group through the gap beside the
// node's branch and the room below the group, never behind a sibling branch (wgRoute); each is
// labelled with its ID and status, its condition and its cap: forward ones solid, backward ones
// dashed, a node's edge onto itself dotted. Every string
// is set as text. A classic script, loaded in order with defer, sharing the page's globals with the
// others. This file has no import or export on purpose: the compiler keeps it a script, so its
// top-level names stay the page's globals.
'use strict';

// The graph's measures, in SVG units.
const WG = {
  // bar: a fork bar's distance below its frame's label row; join: the room under a join bar for its label.
  // stepW and stepH: a step box's least width and its height without marks; text: the room left
  // and right of its text; idCharW and charW: a character's width in the monospace fonts of a
  // step's ID (12 px, bold) and of the rest (11 px; app.css), with some to spare.
  stepW: 176, stepH: 46, gapY: 26, gapX: 18, pad: 12, label: 20, bar: 6, fork: 18, join: 18, lane: 22, lineH: 14, text: 10, idCharW: 7.6, charW: 6.8, margin: 8,
} as const;

// A node of the flow with its children, in their order.
interface WgTree {
  node: WorkflowViewNode;
  children: WgTree[];
}

// A node with its box, and its children's.
interface WgItem {
  node: WorkflowViewNode;
  x: number;
  y: number;
  w: number;
  h: number;
  parts: WgItem[];
}

// The flow's tree from its nodes (depth-first, each after its group): the first node without a
// parent is the root; null without one.
function wgTree(nodes: readonly WorkflowViewNode[]): WgTree | null {
  const trees = new Map<string, WgTree>();
  let root: WgTree | null = null;
  for (const node of nodes) {
    const tree: WgTree = { node, children: [] };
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

// A cap's count or setting, '' without one.
const wgCapValue = (cap: WorkflowViewTransition['cap']): string => (cap === null ? '' : typeof cap === 'number' ? String(cap) : cap.setting);
const wgCap = (cap: WorkflowViewTransition['cap']): string => (cap === null ? '' : `cap ${wgCapValue(cap)}`);

// A transition's second label line: its condition and its cap, as there are.
const wgEdgeNote = (edge: WorkflowViewTransition): string => [edge.when === null ? '' : `if ${edge.when}`, wgCap(edge.cap)].filter((part) => part !== '').join(' · ');

// A transition in one line: its ID, source, status and destination, then its note in brackets.
function wgEdgeLine(edge: WorkflowViewTransition): string {
  const note = wgEdgeNote(edge);
  return `${edge.id}: on ${edge.status} → ${edge.to}${note === '' ? '' : ` (${note})`}`;
}

// A group's kind in words, a parallel one with its join rule when asked.
const wgKindText = (group: WorkflowViewGroup, withJoin = false): string =>
  (group.kind === 'parallel' ? `parallel${withJoin ? `, join ${wgJoinText(group)}` : ''}` : 'sequence');
const wgJoinText = (group: WorkflowViewGroup): string => (group.join === 'all_pass' ? 'all pass' : String(group.join));

// A step's text, one line each: its ID, its executor and action, and its marks (conditional,
// optional, disabled; '' without any); and its box's size: as wide as its longest line needs
// (at least WG.stepW), as tall as its lines (a line more with marks). No text is cut.
function wgStepText(step: WorkflowViewStep): { sub: string; marks: string; w: number; h: number } {
  const sub = `${step.executor} · ${step.action}`;
  const marks = [step.when === null ? '' : 'if', step.optional ? 'optional' : '', step.enabled ? '' : 'disabled'].filter((mark) => mark !== '').join(' · ');
  const text = Math.max(step.id.length * WG.idCharW, sub.length * WG.charW, marks.length * WG.charW);
  return { sub, marks, w: Math.max(WG.stepW, Math.ceil(text + 2 * WG.text)), h: WG.stepH + (marks === '' ? 0 : 16) };
}

// A group frame's label: its ID and kind, from WG.text in from the frame's left edge.
const wgGroupLabel = (group: WorkflowViewGroup): string => `${group.id} · ${wgKindText(group)}`;
// The frame width the label needs: the label, with WG.text of room on each side.
const wgLabelWidth = (group: WorkflowViewGroup): number => Math.ceil(wgGroupLabel(group).length * WG.charW + 2 * WG.text);

// The node's size, its children's measured first; the flow's own group (root) has no frame. A
// framed group is at least as wide as its label, its children centred in it (wgPlace).
function wgMeasure(tree: WgTree, root: boolean): WgItem {
  const node = tree.node;
  if (node.type === 'step') {
    const { w, h } = wgStepText(node);
    return { node, x: 0, y: 0, w, h, parts: [] };
  }
  const parts = tree.children.map((child) => wgMeasure(child, false));
  if (node.kind === 'parallel') {
    const inner = parts.reduce((sum, part) => sum + part.w, 0) + WG.gapX * Math.max(0, parts.length - 1);
    const tall = Math.max(0, ...parts.map((part) => part.h));
    const w = Math.max(Math.max(inner, WG.stepW) + 2 * WG.pad, wgLabelWidth(node));
    return { node, x: 0, y: 0, w, h: WG.label + WG.bar + WG.fork + tall + WG.fork + WG.join + WG.pad, parts };
  }
  const wide = Math.max(WG.stepW, ...parts.map((part) => part.w));
  const inner = parts.reduce((sum, part) => sum + part.h, 0) + WG.gapY * Math.max(0, parts.length - 1);
  return root ? { node, x: 0, y: 0, w: wide, h: inner, parts } : { node, x: 0, y: 0, w: Math.max(wide + 2 * WG.pad, wgLabelWidth(node)), h: WG.label + inner + WG.pad, parts };
}

// Places the item at x, y and its children inside it.
function wgPlace(item: WgItem, x: number, y: number, root: boolean): void {
  item.x = x;
  item.y = y;
  if (item.node.type === 'step') {
    return;
  }
  if (item.node.kind === 'parallel') {
    const inner = item.parts.reduce((sum, part) => sum + part.w, 0) + WG.gapX * Math.max(0, item.parts.length - 1);
    let left = x + (item.w - inner) / 2;
    for (const part of item.parts) {
      wgPlace(part, left, y + WG.label + WG.bar + WG.fork, false);
      left += part.w + WG.gapX;
    }
    return;
  }
  let top = y + (root ? 0 : WG.label);
  for (const part of item.parts) {
    wgPlace(part, x + (item.w - part.w) / 2, top, false);
    top += part.h + WG.gapY;
  }
}

// An arrow's head at x, y, pointing down or left.
function wgHead(x: number, y: number, direction: 'down' | 'left', className: string): SVGElement {
  const points = direction === 'down' ? `${x - 4},${y - 6} ${x + 4},${y - 6} ${x},${y}` : `${x + 6},${y - 4} ${x + 6},${y + 4} ${x},${y}`;
  return svgEl('polygon', { points, class: className });
}

// A line of the declared order from (x, y1) down to (x, y2), with its head unless head is false.
function wgDown(layer: SVGElement, x: number, y1: number, y2: number, className: string, head = true): void {
  layer.append(svgEl('line', { x1: x, y1, x2: x, y2, class: className }));
  if (head) {
    layer.append(wgHead(x, y2, 'down', `${className} wg-head`));
  }
}

const wgMid = (item: WgItem): number => item.x + item.w / 2;

// A placed parallel group's join bar: under its label row and fork bar, the room below the fork,
// its tallest branch and as much room again above the join.
const wgJoinY = (item: WgItem): number => item.y + WG.label + WG.bar + WG.fork + Math.max(0, ...item.parts.map((part) => part.h)) + WG.fork;

// A node drawn: a step's box (wgDrawStep); a group's frame and label, a parallel group's fork and
// join bars, and the declared order's lines between its children, then each child drawn.
function wgDrawNode(item: WgItem, frames: SVGElement, order: SVGElement, boxes: SVGElement, root: boolean, onSelect: (id: string) => void): void {
  const node = item.node;
  if (node.type === 'step') {
    wgDrawStep(item, node, boxes, onSelect);
    return;
  }
  if (!root) {
    const frame = svgEl('g', { class: `wg-group wg-${node.kind}`, 'data-wfgroup': node.id });
    frame.append(svgEl('rect', { x: item.x, y: item.y, width: item.w, height: item.h, rx: 8 }));
    frame.append(svgEl('text', { x: item.x + WG.text, y: item.y + 14, class: 'wg-glabel' }, wgGroupLabel(node)));
    frames.append(frame);
  }
  if (node.kind === 'parallel') {
    const fork = item.y + WG.label + WG.bar;
    const join = wgJoinY(item);
    for (const y of [fork, join]) {
      order.append(svgEl('line', { x1: item.x + WG.pad, y1: y, x2: item.x + item.w - WG.pad, y2: y, class: 'wg-bar' }));
    }
    // Under the first branch, clear of the gaps the transitions run down.
    order.append(svgEl('text', { x: item.x + WG.pad, y: join + 14, class: 'wg-join' }, `join: ${wgJoinText(node)}`));
    for (const part of item.parts) {
      wgDown(order, wgMid(part), fork, part.y, 'wg-order');
      wgDown(order, wgMid(part), part.y + part.h, join, 'wg-order', false);
    }
  } else {
    item.parts.forEach((part, index) => {
      const next = item.parts[index + 1];
      if (next !== undefined) {
        wgDown(order, wgMid(part), part.y + part.h, next.y, 'wg-order');
      }
    });
  }
  for (const part of item.parts) {
    wgDrawNode(part, frames, order, boxes, false, onSelect);
  }
}

// A step's box: its ID, its executor and action, its marks; a click selects it.
function wgDrawStep(item: WgItem, step: WorkflowViewStep, boxes: SVGElement, onSelect: (id: string) => void): void {
  const { sub, marks } = wgStepText(step);
  const kind = step.executor_kind ?? 'unknown';
  const box = svgEl('g', { class: `wg-step wg-kind-${kind}${step.enabled ? '' : ' wg-disabled'}`, 'data-wfstep': step.id });
  box.append(svgEl('title', {}, `${step.id}: ${sub}${marks === '' ? '' : ` (${marks})`}`));
  box.append(svgEl('rect', { x: item.x, y: item.y, width: item.w, height: item.h, rx: 6 }));
  box.append(svgEl('text', { x: item.x + WG.text, y: item.y + 18, class: 'wg-id' }, step.id));
  box.append(svgEl('text', { x: item.x + WG.text, y: item.y + 35, class: 'wg-sub' }, sub));
  if (marks !== '') {
    box.append(svgEl('text', { x: item.x + WG.text, y: item.y + 51, class: 'wg-mark' }, marks));
  }
  box.addEventListener('click', () => onSelect(step.id));
  boxes.append(box);
}

// Every placed node by its ID, and each one's parent.
function wgIndex(item: WgItem, ids: Map<string, WgItem>, parents: Map<WgItem, WgItem>, parent?: WgItem): void {
  ids.set(item.node.id, item);
  if (parent !== undefined) {
    parents.set(item, parent);
  }
  for (const part of item.parts) {
    wgIndex(part, ids, parents, item);
  }
}

interface WgPoint {
  x: number;
  y: number;
}

const wgParallel = (item: WgItem): boolean => item.node.type === 'group' && item.node.kind === 'parallel';

// The free room below a node inside its parent: down to a parallel parent's join bar, the gap to
// the next node of a sequence, the padding under the last node of a framed sequence, the gap below
// the flow's last node.
function wgRoomBelow(item: WgItem, parents: ReadonlyMap<WgItem, WgItem>): number {
  const parent = parents.get(item);
  if (parent === undefined) {
    return WG.gapY;
  }
  if (wgParallel(parent)) {
    return wgJoinY(parent) - (item.y + item.h);
  }
  return parent.parts.at(-1) !== item || !parents.has(parent) ? WG.gapY : WG.pad;
}

// A transition's way between a node and the lanes, from the node's right edge at y: for each
// parallel group around the node, innermost first, along the room below the node's branch to the
// gap right of that branch, down that gap to the room below the group. So it never runs behind a
// sibling branch, which sits beside the node at its height. share 1 is a leaving edge's line and
// share 2 an arriving one's, a third and two thirds into each gap, so the two never overlap.
function wgRoute(item: WgItem, y: number, parents: ReadonlyMap<WgItem, WgItem>, share: 1 | 2): WgPoint[] {
  const points: WgPoint[] = [{ x: item.x + item.w, y }];
  let child = item;
  for (let parent = parents.get(item); parent !== undefined; child = parent, parent = parents.get(parent)) {
    if (!wgParallel(parent)) {
      continue;
    }
    const x = child.x + child.w + (share * Math.min(WG.gapX, WG.pad)) / 3;
    const down = parent.y + parent.h + (share * wgRoomBelow(parent, parents)) / 3;
    points.push({ x, y: points.at(-1)!.y }, { x, y: down });
  }
  return points;
}

// The explicit transitions on their lanes, the shortest span nearest the flow, and their labels
// in a column right of the lanes, each at its edge's middle or below the label above it; the
// right edge of the labels and the bottom of the labels and the lines.
function wgDrawEdges(edges: readonly WorkflowViewTransition[], placed: ReadonlyMap<string, WgItem>, parents: ReadonlyMap<WgItem, WgItem>, right: number, layer: SVGElement): { right: number; bottom: number } {
  // A step's lines leave below its middle and arrive above it; a group's leave at its end and arrive at its start.
  const way = (id: string, out: boolean): WgPoint[] | undefined => {
    const item = placed.get(id);
    if (item === undefined) {
      return undefined;
    }
    const y = item.node.type === 'step' ? item.y + item.h / 2 + (out ? 6 : -6) : out ? item.y + item.h - 10 : item.y + 10;
    return wgRoute(item, y, parents, out ? 1 : 2);
  };
  const routed = edges.map((edge) => ({ edge, from: way(edge.from, true), to: way(edge.to, false) }))
    .filter((route): route is { edge: WorkflowViewTransition; from: WgPoint[]; to: WgPoint[] } => route.from !== undefined && route.to !== undefined)
    .map((route) => ({ ...route, start: route.from.at(-1)!.y, end: route.to.at(-1)!.y }))
    .sort((a, b) => Math.abs(a.start - a.end) - Math.abs(b.start - b.end));
  const labelsX = right + WG.lane * (routed.length + 1);
  let below = -Infinity;
  let lowest = -Infinity;
  let widest = labelsX;
  const labels = routed.map((route, lane) => ({ ...route, lane, y: (route.start + route.end) / 2 })).sort((a, b) => a.y - b.y);
  for (const { edge, from, to, start, end, lane, y: middle } of labels) {
    const x = right + WG.lane * (lane + 1);
    const group = svgEl('g', { class: `wg-edge wg-${edge.direction}`, 'data-wfedge': edge.id });
    group.append(svgEl('title', {}, `${edge.from} · ${wgEdgeLine(edge)}`));
    const target = to[0]!;
    const points = [...from, { x, y: start }, { x, y: end }, ...to.slice(1).reverse(), { x: target.x + 6, y: target.y }];
    lowest = Math.max(lowest, ...points.map((point) => point.y));
    group.append(svgEl('path', { d: points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' '), class: 'wg-line' }));
    group.append(wgHead(target.x, target.y, 'left', 'wg-head'));
    const y = Math.max(middle, below + 2 * WG.lineH + 4);
    below = y;
    group.append(svgEl('line', { x1: x, y1: y, x2: labelsX - 4, y2: y, class: 'wg-leader' }));
    const title = `${edge.id} · ${edge.status}`;
    const note = wgEdgeNote(edge);
    group.append(svgEl('text', { x: labelsX, y: y + 4, class: 'wg-elabel' }, title));
    if (note !== '') {
      group.append(svgEl('text', { x: labelsX, y: y + 4 + WG.lineH, class: 'wg-enote' }, note));
    }
    widest = Math.max(widest, labelsX + WG.charW * Math.max(title.length, note.length));
    layer.append(group);
  }
  return { right: widest, bottom: Math.max(below + 2 * WG.lineH, lowest) };
}

// The graph of a flow and its transitions; a click on a step calls onSelect with its ID.
function wgGraph(flow: WgTree, edges: readonly WorkflowViewTransition[], onSelect: (id: string) => void): SVGElement {
  const root = wgMeasure(flow, true);
  wgPlace(root, WG.margin, WG.margin, true);
  const frames = svgEl('g', { class: 'wg-frames' });
  const order = svgEl('g', { class: 'wg-orders' });
  const boxes = svgEl('g', { class: 'wg-steps' });
  const lanes = svgEl('g', { class: 'wg-edges' });
  wgDrawNode(root, frames, order, boxes, true, onSelect);
  const ids = new Map<string, WgItem>();
  const parents = new Map<WgItem, WgItem>();
  wgIndex(root, ids, parents);
  const labels = wgDrawEdges(edges, ids, parents, root.x + root.w, lanes);
  const width = Math.ceil(labels.right + WG.margin);
  const height = Math.ceil(Math.max(root.y + root.h, labels.bottom) + WG.margin);
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'group', 'aria-label': `The flow ${flow.node.id}`, class: 'wg-svg' });
  svg.append(frames, order, lanes, boxes);
  return svg;
}

// Marks the step of the ID as selected in the graph (none: null).
function wgMark(svg: Element, id: string | null): void {
  for (const box of svg.querySelectorAll<SVGElement>('[data-wfstep]')) {
    box.classList.toggle('wg-sel', box.dataset.wfstep === id);
  }
}
