/**
 * Where the tidy-up puts each card, and which way each connection runs between them.
 *
 * ⚠ THE MAIN PATH IS ONE STRAIGHT COLUMN AND EVERY BRANCH STEPS OUT TO THE RIGHT. A
 * general graph layout (dagre, before 2026-12-12) balanced the cards around their
 * neighbours, so a 21-step issue workflow drifted diagonally down the canvas, and the
 * eight `failure` lines into one "blocked" card fanned across it. People asked for a
 * layout they can read, "especially the branches". So the layout first decides which
 * path is the main one (`mainPath`), stands it in column 0, and gives every other card a
 * column of its own lane to the right, where the lines into it run without crossing a card.
 *
 * Lines run at right angles and turn only in the gaps between rows (`routeEdges`), so a
 * branch leaves its card, turns right in the gap below it, and goes down its own lane.
 * Every function is pure and judged on positions alone, without a browser.
 *
 * ⚠ THE CLEAN-UP IS A SECOND GRAPH, LAID OUT ON ITS OWN AND TO THE RIGHT OF THE FIRST. Its
 * entry is a second root with no line into it, and no line joins the two graphs. Laid out as
 * one graph, the entry took the first free column beside the main path, and the main graph's
 * branches then ran their lanes around or through it. So each graph is placed alone, the
 * clean-up starts a column gap past the main graph's last column, and a line routes around
 * the cards of its own graph only.
 *
 * ⚠ A REPEAT GROUP IS A FRAME, AND ITS STEPS ARE A GRAPH OF THEIR OWN INSIDE IT. No line crosses
 * the frame (the parser refuses one), so the frame is laid out as one card of the outer graph,
 * as big as its steps need, and its steps are laid out inside it the same way. The row and the
 * column the frame stands in grow to its size, so nothing outside lands on it. Its "again"
 * lines are not drawn at all: a line back up to the frame would run across the cards it frames,
 * so the step it leaves carries a small return mark instead (canvas-model.ts).
 */
import { cleanupNodeIds, edgeConditions, effectiveEdges, isAgainEdge, isTriggerType, REPEAT_TYPE, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from "@pdmux/core";

/** The card the canvas draws. Layout and insertion place nodes by it. */
export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 64;
/** Between rows: a condition's label and the "+" sit here, and lines turn here. */
export const ROW_GAP = 64;
/** Between columns: the lanes lines run down. */
export const COLUMN_GAP = 64;
/** A repeat group's frame: room on each side of its steps, and its header above them. */
export const FRAME_PAD = 16;
export const FRAME_HEADER = 40;

type Point = { x: number; y: number };
type Rect = { x: number; y: number; width: number; height: number };

/**
 * Where a repeat group's frame is drawn: around its steps where they are, with its header above
 * them; an empty group, at its own position with room for one card.
 */
export function frameBox(definition: Pick<WorkflowDefinition, "nodes">, group: WorkflowNode): Rect {
  const inside = definition.nodes.filter((node) => node.group === group.id);
  if (inside.length === 0) return { x: group.position.x, y: group.position.y, width: NODE_WIDTH + FRAME_PAD * 2, height: FRAME_HEADER + NODE_HEIGHT + FRAME_PAD };
  const x = Math.min(...inside.map((node) => node.position.x)) - FRAME_PAD;
  const y = Math.min(...inside.map((node) => node.position.y)) - FRAME_HEADER;
  const right = Math.max(...inside.map((node) => node.position.x + NODE_WIDTH)) + FRAME_PAD;
  const bottom = Math.max(...inside.map((node) => node.position.y + NODE_HEIGHT)) + FRAME_PAD;
  return { x, y, width: right - x, height: bottom - y };
}

/** Where each node is drawn: a card's own box, a repeat group's frame. */
export function boxesOf(definition: Pick<WorkflowDefinition, "nodes">): Map<string, Rect> {
  return new Map(definition.nodes.map((node) => [node.id, node.type === REPEAT_TYPE ? frameBox(definition, node) : rectOf(node)] as const));
}

/** The conditions a node branches on, beyond plain success and failure, in its spec's order. */
function branchesOf(node: WorkflowNode | undefined): string[] {
  if (!node) return [];
  return edgeConditions(node).filter((when) => when !== "success" && when !== "failure");
}

/**
 * How strongly an edge carries on the main path. Failure never does; plain success does;
 * of a node's own branches the first one does (an approval's first answer, `found`,
 * `true`, `idle`), because that is how every node and template states its go-ahead.
 */
export function edgePrimacy(edge: Pick<WorkflowEdge, "when">, source: WorkflowNode | undefined): number {
  if (edge.when === "failure") return 0;
  if (edge.when === "success") return 3;
  return branchesOf(source).indexOf(edge.when) === 0 ? 3 : 1;
}

interface Forward {
  /** Edges that run forward; an edge closing a cycle (a draft can have one) is left out. */
  edges: WorkflowEdge[];
  outOf: Map<string, WorkflowEdge[]>;
  into: Map<string, WorkflowEdge[]>;
}

function forwardEdges(definition: WorkflowDefinition): Forward {
  const ids = new Set(definition.nodes.map((node) => node.id));
  const all = definition.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to);
  const outAll = new Map<string, WorkflowEdge[]>();
  for (const edge of all) outAll.set(edge.from, [...(outAll.get(edge.from) ?? []), edge]);
  // Depth-first from the trigger, then from anything not reached: an edge into a node
  // still on the stack closes a cycle.
  const state = new Map<string, "open" | "done">();
  const back = new Set<string>();
  const roots = [...definition.nodes].sort((left, right) => Number(isTriggerType(right.type)) - Number(isTriggerType(left.type)));
  for (const root of roots) {
    if (state.has(root.id)) continue;
    const stack: Array<{ id: string; next: number }> = [{ id: root.id, next: 0 }];
    state.set(root.id, "open");
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const out = outAll.get(top.id) ?? [];
      const edge = out[top.next];
      if (!edge) {
        state.set(top.id, "done");
        stack.pop();
        continue;
      }
      top.next += 1;
      const seen = state.get(edge.to);
      if (seen === "open") back.add(edge.id);
      else if (!seen) {
        state.set(edge.to, "open");
        stack.push({ id: edge.to, next: 0 });
      }
    }
  }
  const edges = all.filter((edge) => !back.has(edge.id));
  const outOf = new Map<string, WorkflowEdge[]>();
  const into = new Map<string, WorkflowEdge[]>();
  for (const edge of edges) {
    outOf.set(edge.from, [...(outOf.get(edge.from) ?? []), edge]);
    into.set(edge.to, [...(into.get(edge.to) ?? []), edge]);
  }
  return { edges, outOf, into };
}

/** Each node's row: one below the lowest of the nodes that lead to it (longest path). */
function ranksOf(definition: WorkflowDefinition, forward: Forward): Map<string, number> {
  const rank = new Map<string, number>();
  const waiting = new Map(definition.nodes.map((node) => [node.id, forward.into.get(node.id)?.length ?? 0] as const));
  const ready = definition.nodes.filter((node) => waiting.get(node.id) === 0).map((node) => node.id);
  for (const id of ready) rank.set(id, 0);
  while (ready.length > 0) {
    const id = ready.shift()!;
    for (const edge of forward.outOf.get(id) ?? []) {
      rank.set(edge.to, Math.max(rank.get(edge.to) ?? 0, (rank.get(id) ?? 0) + 1));
      const left = (waiting.get(edge.to) ?? 1) - 1;
      waiting.set(edge.to, left);
      if (left === 0) ready.push(edge.to);
    }
  }
  return rank;
}

/** How many steps the longest path from each node still has. */
function depthsOf(definition: WorkflowDefinition, forward: Forward, rank: ReadonlyMap<string, number>): Map<string, number> {
  const depth = new Map<string, number>();
  const byRank = [...definition.nodes].sort((left, right) => (rank.get(right.id) ?? 0) - (rank.get(left.id) ?? 0));
  for (const node of byRank) {
    const next = (forward.outOf.get(node.id) ?? []).map((edge) => (depth.get(edge.to) ?? 0) + 1);
    depth.set(node.id, Math.max(0, ...next));
  }
  return depth;
}

/**
 * The main path: from the trigger, each step follows its strongest edge (`edgePrimacy`),
 * then the one that leads furthest, then the one written first.
 */
export function mainPath(definition: WorkflowDefinition): string[] {
  const forward = forwardEdges(definition);
  const rank = ranksOf(definition, forward);
  const depth = depthsOf(definition, forward, rank);
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const start = definition.nodes.find((node) => isTriggerType(node.type)) ?? definition.nodes.find((node) => !forward.into.has(node.id));
  if (!start) return [];
  const path = [start.id];
  const on = new Set(path);
  for (let current = start.id; ; ) {
    const options = (forward.outOf.get(current) ?? []).filter((edge) => !on.has(edge.to));
    let best: WorkflowEdge | undefined;
    for (const edge of options) {
      if (!best) {
        best = edge;
        continue;
      }
      const source = byId.get(current);
      const score = edgePrimacy(edge, source) - edgePrimacy(best, source);
      if (score > 0 || (score === 0 && (depth.get(edge.to) ?? 0) > (depth.get(best.to) ?? 0))) best = edge;
    }
    if (!best) return path;
    path.push(best.to);
    on.add(best.to);
    current = best.to;
  }
}

/**
 * Every node's place: the main path down column 0, each other node in the first column
 * to the right whose lane is free from the row its first line arrives from down to its
 * own row (and on to where it rejoins the main path). The longest lanes are placed first,
 * so a card many branches end in (a "blocked" step) sits next to the main path. A clean-up
 * graph is placed the same way, on its own, starting two column gaps right of the rest.
 *
 * A step's default branches place it like the lines they are (`effectiveEdges`): a step only a
 * default leads to sits below the steps that inherit it, not beside the trigger. They are not
 * drawn, so the lanes they keep clear stay empty in the editor and hold the line a run took.
 */
export function layoutPositions(given: WorkflowDefinition): Map<string, Point> {
  const definition = { ...given, edges: effectiveEdges(given) };
  delete definition.defaults;
  const { main, cleanup } = splitCleanup(definition);
  const positions = placeFramed(main);
  if (cleanup.nodes.length === 0) return positions;
  // A frame reaches its padding past the cards in it; an empty one, its padding on both sides.
  const reach = (id: string): number => {
    const node = main.nodes.find((candidate) => candidate.id === id);
    if (node?.group !== undefined) return NODE_WIDTH + FRAME_PAD;
    return node?.type === REPEAT_TYPE ? NODE_WIDTH + FRAME_PAD * 2 : NODE_WIDTH;
  };
  const right = Math.max(0, ...[...positions].map(([id, point]) => point.x + reach(id)));
  const offset = positions.size === 0 ? 0 : right + COLUMN_GAP * 2;
  for (const [id, point] of placeGraph(cleanup)) positions.set(id, { x: point.x + offset, y: point.y });
  return positions;
}

/** The main graph and the clean-up graph, each with only the edges inside it. */
function splitCleanup(definition: WorkflowDefinition): { main: WorkflowDefinition; cleanup: WorkflowDefinition } {
  const ids = cleanupNodeIds(definition);
  const inside = (edge: WorkflowEdge): boolean => ids.has(edge.from) && ids.has(edge.to);
  const outside = (edge: WorkflowEdge): boolean => !ids.has(edge.from) && !ids.has(edge.to);
  return {
    main: { ...definition, nodes: definition.nodes.filter((node) => !ids.has(node.id)), edges: definition.edges.filter(outside) },
    cleanup: { ...definition, nodes: definition.nodes.filter((node) => ids.has(node.id)), edges: definition.edges.filter(inside) },
  };
}

/**
 * Places a graph with repeat groups in it: the groups' steps inside their frames, each frame as
 * one card of the graph around it, and every row and column a frame stands in as big as it.
 */
function placeFramed(definition: WorkflowDefinition): Map<string, Point> {
  const groups = definition.nodes.filter((node) => node.type === REPEAT_TYPE);
  if (groups.length === 0) return placeGraph(definition);
  const outerIds = new Set(definition.nodes.filter((node) => node.group === undefined).map((node) => node.id));
  const outer = { ...definition, nodes: definition.nodes.filter((node) => outerIds.has(node.id)), edges: definition.edges.filter((edge) => outerIds.has(edge.from) && outerIds.has(edge.to)) };
  const base = placeGraph(outer);
  const stepX = NODE_WIDTH + COLUMN_GAP;
  const stepY = NODE_HEIGHT + ROW_GAP;
  const wider = new Map<number, number>();
  const taller = new Map<number, number>();
  const bodies = new Map<string, Map<string, Point>>();
  for (const group of groups) {
    const ids = new Set(definition.nodes.filter((node) => node.group === group.id).map((node) => node.id));
    const body = placeGraph({ ...definition, nodes: definition.nodes.filter((node) => ids.has(node.id)), edges: definition.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)) });
    bodies.set(group.id, body);
    const width = Math.max(NODE_WIDTH, ...[...body.values()].map((point) => point.x + NODE_WIDTH)) + FRAME_PAD * 2;
    const height = Math.max(NODE_HEIGHT, ...[...body.values()].map((point) => point.y + NODE_HEIGHT)) + FRAME_HEADER + FRAME_PAD;
    const at = base.get(group.id) ?? { x: 0, y: 0 };
    const column = Math.round(at.x / stepX);
    const row = Math.round(at.y / stepY);
    // The frame starts its padding left of its column, into the gap, so its first step stands in
    // the column and a frame of one column is centred on it like a card.
    wider.set(column, Math.max(wider.get(column) ?? 0, width - NODE_WIDTH - FRAME_PAD));
    taller.set(row, Math.max(taller.get(row) ?? 0, height - NODE_HEIGHT));
  }
  const before = (grown: ReadonlyMap<number, number>, index: number): number => [...grown].reduce((sum, [at, extra]) => sum + (at < index ? extra : 0), 0);
  const positions = new Map<string, Point>();
  for (const [id, at] of base) {
    const x = at.x + before(wider, Math.round(at.x / stepX)) - (byType(definition, id) === REPEAT_TYPE ? FRAME_PAD : 0);
    positions.set(id, { x, y: at.y + before(taller, Math.round(at.y / stepY)) });
  }
  for (const group of groups) {
    const frame = positions.get(group.id) ?? { x: 0, y: 0 };
    for (const [id, at] of bodies.get(group.id) ?? []) positions.set(id, { x: frame.x + FRAME_PAD + at.x, y: frame.y + FRAME_HEADER + at.y });
  }
  return positions;
}

function byType(definition: WorkflowDefinition, id: string): string | undefined {
  return definition.nodes.find((node) => node.id === id)?.type;
}

function placeGraph(definition: WorkflowDefinition): Map<string, Point> {
  const forward = forwardEdges(definition);
  const rank = ranksOf(definition, forward);
  const spine = mainPath(definition);
  const onSpine = new Set(spine);
  const column = new Map<string, number>(spine.map((id) => [id, 0] as const));
  const order = new Map(definition.nodes.map((node, index) => [node.id, index] as const));

  // Rows each node keeps clear in its column: from below its first source to its own row,
  // and down to just above a main-path node it leads back to.
  const lane = (id: string): { from: number; to: number } => {
    const own = rank.get(id) ?? 0;
    const sources = (forward.into.get(id) ?? []).map((edge) => rank.get(edge.from) ?? 0);
    const rejoins = (forward.outOf.get(id) ?? []).filter((edge) => onSpine.has(edge.to)).map((edge) => (rank.get(edge.to) ?? 0) - 1);
    return { from: sources.length > 0 ? Math.min(...sources) + 1 : own, to: Math.max(own, ...rejoins) };
  };
  const taken = new Map<number, Array<{ from: number; to: number }>>();
  const free = (col: number, rows: { from: number; to: number }): boolean =>
    (taken.get(col) ?? []).every((used) => rows.to < used.from || rows.from > used.to);

  const rest = definition.nodes.filter((node) => !onSpine.has(node.id)).map((node) => ({ id: node.id, rows: lane(node.id) }));
  rest.sort((left, right) =>
    (right.rows.to - right.rows.from) - (left.rows.to - left.rows.from)
    || (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0)
    || (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
  for (const { id, rows } of rest) {
    // Under a side node that leads to it, when that lane is free: a side chain stays a column.
    const beside = (forward.into.get(id) ?? []).map((edge) => column.get(edge.from)).filter((col): col is number => col !== undefined && col > 0);
    let chosen = beside.find((col) => free(col, rows));
    for (let col = 1; chosen === undefined; col++) if (free(col, rows)) chosen = col;
    column.set(id, chosen);
    taken.set(chosen, [...(taken.get(chosen) ?? []), rows]);
  }

  const positions = new Map<string, Point>();
  for (const node of definition.nodes) {
    positions.set(node.id, { x: (column.get(node.id) ?? 0) * (NODE_WIDTH + COLUMN_GAP), y: (rank.get(node.id) ?? 0) * (NODE_HEIGHT + ROW_GAP) });
  }
  return positions;
}

/**
 * How a line runs from the bottom of its source card to the top of its target card.
 * `straight` is one vertical; `step` runs down, across at `y` and down again; `detour`
 * goes around cards in its way through a lane at `x`. A line going up or sideways has
 * no route and the canvas draws its usual curve.
 */
export type EdgeRoute =
  /** `beside`: the label sits beside the line, on that side, clear of a sibling's run across. */
  | { kind: "straight"; beside?: "left" | "right" }
  | { kind: "step"; y: number }
  | { kind: "detour"; y1: number; x: number; y2: number };

/** The corners a route makes between `from` and `to`. */
export function routePoints(route: EdgeRoute, from: Point, to: Point): Point[] {
  if (route.kind === "straight") return [from, to];
  if (route.kind === "step") return [from, { x: from.x, y: route.y }, { x: to.x, y: route.y }, to];
  return [from, { x: from.x, y: route.y1 }, { x: route.x, y: route.y1 }, { x: route.x, y: route.y2 }, { x: to.x, y: route.y2 }, to];
}

/** Whether an axis-aligned segment passes through `rect`. */
function crosses(a: Point, b: Point, rect: Rect): boolean {
  const left = Math.min(a.x, b.x);
  const right = Math.max(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const bottom = Math.max(a.y, b.y);
  return left < rect.x + rect.width && right > rect.x && top < rect.y + rect.height && bottom > rect.y;
}

function collisions(points: Point[], obstacles: readonly Rect[]): number {
  let count = 0;
  for (const rect of obstacles) {
    for (let i = 1; i < points.length; i++) {
      if (crosses(points[i - 1]!, points[i]!, rect)) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

const rectOf = (node: WorkflowNode): Rect => ({ x: node.position.x, y: node.position.y, width: NODE_WIDTH, height: NODE_HEIGHT });
/** The least drop a line needs to turn: anything shorter is drawn as the library's curve. */
const MIN_DROP = 16;

/**
 * A route for every edge that runs downward, from where the cards are now (a person may
 * have moved them): the first of straight, a step turning below the source, a step turning
 * above the target, or a detour, that passes through no other card; else the one passing
 * through the fewest.
 */
export function routeEdges(definition: WorkflowDefinition): Map<string, EdgeRoute> {
  const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const rects = boxesOf(definition);
  // A line goes around the cards of its own graph: the main graph's detours stay left of the
  // clean-up, a line inside a repeat group's frame goes around the cards in it, and a line
  // outside goes around the frame as one card.
  const cleanup = cleanupNodeIds(definition);
  const routes = new Map<string, EdgeRoute>();
  for (const edge of definition.edges) {
    const source = byId.get(edge.from);
    const target = byId.get(edge.to);
    if (!source || !target || source === target || isAgainEdge(definition, edge)) continue;
    const ownGraph = cleanup.has(source.id);
    const out = rects.get(source.id) ?? rectOf(source);
    const into = rects.get(target.id) ?? rectOf(target);
    const from = { x: out.x + out.width / 2, y: out.y + out.height };
    const to = { x: into.x + into.width / 2, y: into.y };
    const drop = to.y - from.y;
    if (drop < MIN_DROP) continue;
    const obstacles = [...rects.entries()]
      .filter(([id]) => id !== source.id && id !== target.id && cleanup.has(id) === ownGraph && byId.get(id)?.group === source.group)
      .map(([, rect]) => rect);
    const below = from.y + Math.min(ROW_GAP / 2, drop / 2);
    const above = to.y - Math.min(ROW_GAP / 2, drop / 2);
    const candidates: EdgeRoute[] = [];
    if (Math.abs(to.x - from.x) < 1) candidates.push({ kind: "straight" });
    else if (to.x > from.x) candidates.push({ kind: "step", y: below }, { kind: "step", y: above });
    else candidates.push({ kind: "step", y: above }, { kind: "step", y: below });
    // Around everything between the two rows, on the right.
    const between = obstacles.filter((rect) => rect.y < to.y && rect.y + rect.height > from.y);
    const lane = Math.max(from.x, to.x, ...between.map((rect) => rect.x + rect.width)) + COLUMN_GAP / 2;
    candidates.push({ kind: "detour", y1: below, x: lane, y2: above });
    let best = candidates[0]!;
    let fewest = Number.POSITIVE_INFINITY;
    for (const candidate of candidates) {
      const count = collisions(routePoints(candidate, from, to), obstacles);
      if (count < fewest) {
        best = candidate;
        fewest = count;
      }
      if (count === 0) break;
    }
    routes.set(edge.id, best);
  }
  besideSiblings(definition, byId, routes);
  return routes;
}

/** A label chip's height on a touch screen, the taller of the two. */
const LABEL_HEIGHT = 36;

/**
 * A straight branch's label sits in the middle of its line, and that is the height where a
 * branch of the same card that steps aside runs across. Both labels then sit on the same
 * row and the wider one covers the other (a claim's "When nothing overlaps" and "When it
 * overlaps", measured on 2026-12-14). The straight one moves beside its line, on the side
 * the other does not go. A `success` line shows no label, only its "+", and stays on its line.
 */
function besideSiblings(definition: WorkflowDefinition, byId: ReadonlyMap<string, WorkflowNode>, routes: Map<string, EdgeRoute>): void {
  for (const edge of definition.edges) {
    if (edge.when === "success" || routes.get(edge.id)?.kind !== "straight") continue;
    const source = byId.get(edge.from);
    const target = byId.get(edge.to);
    if (!source || !target) continue;
    const middle = (source.position.y + NODE_HEIGHT + target.position.y) / 2;
    for (const other of definition.edges) {
      const sibling = routes.get(other.id);
      const goesTo = byId.get(other.to);
      if (other.from !== edge.from || !sibling || sibling.kind === "straight" || !goesTo) continue;
      const across = sibling.kind === "step" ? sibling.y : sibling.y1;
      if (Math.abs(across - middle) >= LABEL_HEIGHT) continue;
      const right = sibling.kind === "detour" || goesTo.position.x > source.position.x;
      routes.set(edge.id, { kind: "straight", beside: right ? "left" : "right" });
    }
  }
}

/** How far before its turn toward the target a label sits on a run across. */
const LABEL_INSET = 72;

/**
 * An SVG path through `points` with rounded corners, and where its label goes: on its first
 * run across, just before the line turns toward its target, else the middle of its one line.
 *
 * ⚠ NOT THE MIDDLE OF THE RUN. Branches of one card share the start of that run (two
 * `waiting` lines, an approval's Continue and Stop), so a label in the middle of each sat on
 * the other's line and named neither. Just before its own turn, a label names the line that
 * leaves the run there.
 */
export function roundedPath(points: readonly Point[], radius = 8): { path: string; label: Point } {
  const first = points[0];
  if (!first) return { path: "", label: { x: 0, y: 0 } };
  let path = `M ${first.x} ${first.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const before = points[i - 1]!;
    const corner = points[i]!;
    const after = points[i + 1]!;
    const r = Math.min(radius, Math.hypot(corner.x - before.x, corner.y - before.y) / 2, Math.hypot(after.x - corner.x, after.y - corner.y) / 2);
    const into = { x: corner.x - Math.sign(corner.x - before.x) * r, y: corner.y - Math.sign(corner.y - before.y) * r };
    const out = { x: corner.x + Math.sign(after.x - corner.x) * r, y: corner.y + Math.sign(after.y - corner.y) * r };
    path += ` L ${into.x} ${into.y} Q ${corner.x} ${corner.y} ${out.x} ${out.y}`;
  }
  const last = points[points.length - 1]!;
  path += ` L ${last.x} ${last.y}`;
  const across = points.findIndex((point, i) => i > 0 && point.y === points[i - 1]!.y && point.x !== points[i - 1]!.x);
  const a = across > 0 ? points[across - 1]! : first;
  const b = across > 0 ? points[across]! : last;
  if (across <= 0) return { path, label: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  const run = b.x - a.x;
  return { path, label: { x: b.x - Math.sign(run) * Math.min(Math.abs(run) / 2, LABEL_INSET), y: b.y } };
}
