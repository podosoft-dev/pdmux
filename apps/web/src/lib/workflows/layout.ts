/**
 * Which way each connection runs between the cards. Where the cards stand is `@pdmux/core`'s
 * `layoutPositions`; the server and the editor's Tidy up run that one rule.
 *
 * Lines run at right angles and turn only in the gaps between rows (`routeEdges`), so a
 * branch leaves its card, turns right in the gap below it, and goes down its own lane.
 * Every function is pure and judged on positions alone, without a browser.
 */
import { boxesOf, cardRect, COLUMN_GAP, isAgainEdge, ROW_GAP, cleanupNodeIds, type Point, type Rect, type WorkflowDefinition } from "@pdmux/core";

export { boxesOf, COLUMN_GAP, edgePrimacy, FRAME_HEADER, FRAME_PAD, frameBox, layoutPositions, mainPath, NODE_HEIGHT, NODE_WIDTH, ROW_GAP } from "@pdmux/core";

/**
 * How a line runs from the bottom of its source card to the top of its target card.
 * `straight` is one vertical; `step` runs down, across at `y` and down again; `detour`
 * goes around cards in its way through a lane at `x`. A line going up or sideways has
 * no route and the canvas draws its usual curve.
 */
export type EdgeRoute =
  | { kind: "straight"; labelY?: number }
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
  const lines: Array<{ id: string; source: string; sourceGroup: string | undefined; ownGraph: boolean; target: string; from: Point; to: Point; drop: number }> = [];
  for (const edge of definition.edges) {
    const source = byId.get(edge.from);
    const target = byId.get(edge.to);
    if (!source || !target || source === target || isAgainEdge(definition, edge)) continue;
    const out = rects.get(source.id) ?? cardRect(source);
    const into = rects.get(target.id) ?? cardRect(target);
    const from = { x: out.x + out.width / 2, y: out.y + out.height };
    const to = { x: into.x + into.width / 2, y: into.y };
    const drop = to.y - from.y;
    if (drop < MIN_DROP) continue;
    lines.push({ id: edge.id, source: source.id, sourceGroup: source.group, ownGraph: cleanup.has(source.id), target: target.id, from, to, drop });
  }
  const turns = stepTurns(lines);
  for (const line of lines) {
    const { from, to, drop } = line;
    const obstacles = [...rects.entries()]
      .filter(([id]) => id !== line.source && id !== line.target && cleanup.has(id) === line.ownGraph && byId.get(id)?.group === line.sourceGroup)
      .map(([, rect]) => rect);
    const below = from.y + (turns.get(line.id) ?? Math.min(ROW_GAP / 2, drop / 2));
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
    routes.set(line.id, best);
  }
  placeStraightLabels(lines, routes);
  return routes;
}

/**
 * Half the height of a label's chip or "+" where a finger is the pointer (36px; 24px under a mouse), and the air
 * kept between it and a line. The server draws the same geometry for both, so the larger one is used.
 */
const LABEL_HALF = 18;
const LABEL_AIR = 6;

/**
 * Where each branch that turns sideways leaves its card, in the gap below it. Branches of one card that
 * turn the same way used to share one row, so the nearer one's label and "+" lay on the farther one's line.
 * The farthest now turns highest and the nearer ones below it, so every run across is its own and a
 * label sits on a line only its own. The gap is cut into one more piece than there are rows, so the
 * straight branch keeps the lowest piece for its own label (`placeStraightLabels`).
 */
function stepTurns(lines: ReadonlyArray<{ id: string; source: string; from: Point; to: Point; drop: number }>): Map<string, number> {
  const turns = new Map<string, number>();
  const sides = new Map<string, typeof lines[number][]>();
  for (const line of lines) {
    const dx = line.to.x - line.from.x;
    if (Math.abs(dx) < 1) continue;
    const key = `${line.source}:${Math.sign(dx)}`;
    sides.set(key, [...(sides.get(key) ?? []), line]);
  }
  const rows = new Map<string, number>();
  for (const [key, group] of sides) rows.set(key.split(":")[0]!, Math.max(rows.get(key.split(":")[0]!) ?? 0, group.length));
  for (const [key, group] of sides) {
    const count = rows.get(key.split(":")[0]!) ?? group.length;
    const farthest = [...group].sort((a, b) => Math.abs(b.to.x - b.from.x) - Math.abs(a.to.x - a.from.x));
    farthest.forEach((line, index) => {
      const span = Math.min(ROW_GAP, line.drop);
      turns.set(line.id, (span * (index + 1)) / (count + 2));
    });
  }
  return turns;
}

/**
 * A straight branch's label and "+" sit in the middle of its vertical, which is the very height where a
 * sibling that turns sideways leaves the same card, so its "+" lay on the sibling's line and read as the
 * sibling's. Below the lowest of those turns the vertical is its own.
 */
function placeStraightLabels(lines: ReadonlyArray<{ id: string; source: string; from: Point; to: Point }>, routes: Map<string, EdgeRoute>): void {
  for (const line of lines) {
    const route = routes.get(line.id);
    if (route?.kind !== "straight") continue;
    let lowest = Number.NEGATIVE_INFINITY;
    for (const other of lines) {
      const turn = other.source === line.source && other.id !== line.id ? routes.get(other.id) : undefined;
      if (turn?.kind === "step") lowest = Math.max(lowest, turn.y);
      if (turn?.kind === "detour") lowest = Math.max(lowest, turn.y1);
    }
    if (lowest === Number.NEGATIVE_INFINITY) continue;
    const middle = (line.from.y + line.to.y) / 2;
    // Below the turns with the air kept; with many branches the air shrinks before the label runs into the card below.
    const labelY = Math.min(Math.max(middle, lowest + LABEL_HALF + LABEL_AIR), line.to.y - LABEL_HALF);
    if (labelY - LABEL_HALF > lowest) routes.set(line.id, { kind: "straight", labelY });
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
export function roundedPath(points: readonly Point[], radius = 8, straightLabelY?: number): { path: string; label: Point } {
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
  if (across <= 0) return { path, label: { x: (a.x + b.x) / 2, y: straightLabelY ?? (a.y + b.y) / 2 } };
  const run = b.x - a.x;
  return { path, label: { x: b.x - Math.sign(run) * Math.min(Math.abs(run) / 2, LABEL_INSET), y: b.y } };
}
