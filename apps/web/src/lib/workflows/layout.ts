/**
 * Which way each connection runs between the cards. Where the cards stand is `@pdmux/core`'s
 * `layoutPositions`; the server and the editor's Tidy up run that one rule.
 *
 * Lines run at right angles and turn only in the gaps between rows (`routeEdges`), so a
 * branch leaves its card, turns right in the gap below it, and goes down its own lane.
 * Every function is pure and judged on positions alone, without a browser.
 */
import { boxesOf, cardRect, COLUMN_GAP, FRAME_HEADER, FRAME_PAD, frameBox, isAgainEdge, REPEAT_TYPE, ROW_GAP, cleanupNodeIds, type Point, type Rect, type WorkflowDefinition } from "@pdmux/core";

type WorkflowEdge = WorkflowDefinition["edges"][number];

export { boxesOf, COLUMN_GAP, edgePrimacy, FRAME_HEADER, FRAME_PAD, frameBox, layoutPositions, mainPath, NODE_HEIGHT, NODE_WIDTH, ROW_GAP } from "@pdmux/core";

/**
 * How a line runs from the bottom of its source card to the top of its target card.
 * `straight` is one vertical; `step` runs down, across at `y` and down again; `detour`
 * goes around cards in its way through a lane at `x`. A line going up or sideways has
 * no route and the canvas draws its usual curve.
 */
export type EdgeRoute =
  | { kind: "straight"; labelY?: number; folded?: boolean }
  | { kind: "step"; y: number; label?: Point; folded?: boolean }
  | { kind: "detour"; y1: number; x: number; y2: number; label?: Point; folded?: boolean };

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
 * through the fewest. `words` is what a branch's chip says (its width decides how much room the chip
 * needs); without it a branch's chip is taken to be `CHIP_UNKNOWN` wide. `clearLabels: false` leaves every label
 * where the rules above put it, which is what the tests compare the clear places against.
 */
export function routeEdges(definition: WorkflowDefinition, words?: (edge: WorkflowEdge) => string, options: { clearLabels?: boolean; work?: LabelWork } = {}): Map<string, EdgeRoute> {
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
  if (options.clearLabels !== false) placeClearLabels(lines, routes, definition, words, options.work ?? { steps: 0, probes: 0 });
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

/** A chip's width for its words: a Hangul syllable 12px, anything else 7px (a little over the drawn 11px text), plus padding and the "+". */
export function chipWidth(words: string): number {
  return Math.min(CHIP_MAX, [...words].reduce((sum, ch) => sum + (ch.codePointAt(0)! >= 0x1100 ? 12 : 7), 0) + 48);
}
/** The widest a chip is drawn (`max-w-60`): a longer name ends in an ellipsis inside it, and the whole text is its title and its accessible name. */
const CHIP_MAX = 240;
/** A branch's chip when its words are not known: wide enough for the longest condition in either language. */
const CHIP_UNKNOWN = 200;
/** A "+" alone (a plain success line), the touch size. */
const PLUS_ONLY = 36;
/** The least air between two label boxes, and between a label box and a line that is not its own. */
const LABEL_APART = 4;
const LABEL_CLEAR = 2;
/** How far a label keeps from a corner of its own line, where the line is drawn round. */
const LABEL_CORNER = 12;

interface LabelBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function labelBox(at: Point, width: number): LabelBox {
  return { left: at.x - width / 2, right: at.x + width / 2, top: at.y - LABEL_HALF, bottom: at.y + LABEL_HALF };
}

/** Whether an axis-aligned segment passes through `box` grown by `air`. */
function touches(a: Point, b: Point, box: LabelBox, air: number): boolean {
  return Math.min(a.x, b.x) < box.right + air && Math.max(a.x, b.x) > box.left - air && Math.min(a.y, b.y) < box.bottom + air && Math.max(a.y, b.y) > box.top - air;
}

function boxesTouch(one: LabelBox, other: LabelBox): boolean {
  return one.left < other.right + LABEL_APART && other.left < one.right + LABEL_APART && one.top < other.bottom + LABEL_APART && other.top < one.bottom + LABEL_APART;
}

/**
 * Every label (a branch's chip and the "+" that puts a step on the line) sits on a stretch of its own line
 * that no other line uses, clear of every other label and of every card (its own source and target included).
 * The places the rules above give a label are tried first and kept when they are clear; a label that is not (a
 * detour's chip beside the vertical its siblings share, a "+" where another line joins) takes the nearest clear
 * stretch of its own line instead.
 *
 * The work is bounded, so it grows with the cards rather than with their square: what is taken (lines, cards,
 * the labels placed so far) is read through a grid of cells, a label is tried at no more than `PLACES` places,
 * and the labels are solved in groups that could never touch each other, each with a budget of its own.
 *
 * Straight lines go first: they have one vertical and few places to go, and a branch's chip can move along
 * three runs. A label with no clear place at all stays where the rules put it.
 */
function placeClearLabels(
  lines: ReadonlyArray<{ id: string; from: Point; to: Point }>,
  routes: Map<string, EdgeRoute>,
  definition: WorkflowDefinition,
  words: ((edge: WorkflowEdge) => string) | undefined,
  work: LabelWork,
): void {
  const edges = new Map(definition.edges.map((edge) => [edge.id, edge] as const));
  const drawn = lines.flatMap((line) => {
    const route = routes.get(line.id);
    return route ? [{ line, route, points: routePoints(route, line.from, line.to) }] : [];
  });
  const widthOf = (id: string): number => {
    const edge = edges.get(id);
    if (!edge || edge.when === "success") return PLUS_ONLY;
    return words ? Math.max(PLUS_ONLY, chipWidth(words(edge))) : CHIP_UNKNOWN;
  };
  // Which label gives way when two compete is the later branch in its card's own branch order: the folds are allowed
  // to the latest branches first (`mayFold`, below), and a label folds only when no whole place of its own is clear.
  const seen = new Map<string, number>();
  const rank = new Map<string, number>();
  definition.edges.forEach((edge) => {
    const branch = seen.get(edge.from) ?? 0;
    seen.set(edge.from, branch + 1);
    rank.set(edge.id, branch);
  });
  const position = new Map(definition.edges.map((edge, index) => [edge.id, index] as const));
  // Straight lines are decided first: they have one vertical and few places to go.
  const order = [...drawn.filter((entry) => entry.route.kind === "straight"), ...drawn.filter((entry) => entry.route.kind !== "straight")].sort((a, b) => Number(b.route.kind === "straight") - Number(a.route.kind === "straight") || (position.get(a.line.id) ?? 0) - (position.get(b.line.id) ?? 0));
  type Entry = (typeof order)[number];
  // What a label must keep clear of: every line's segments, and every card.
  const segments = new BoxGrid<{ entry: Entry; a: Point; b: Point }>(work);
  for (const entry of order) {
    entry.points.forEach((point, i) => {
      if (i === 0) return;
      const a = entry.points[i - 1]!;
      segments.add({ left: Math.min(a.x, point.x), right: Math.max(a.x, point.x), top: Math.min(a.y, point.y), bottom: Math.max(a.y, point.y) }, { entry, a, b: point });
    });
  }
  const cards = new BoxGrid<true>(work);
  for (const box of cardBoxes(definition)) cards.add(box, true);
  const same = new Map<Entry, Set<Entry>>();
  const sameLine = (one: Entry, other: Entry): boolean => {
    let known = same.get(one);
    if (!known) same.set(one, (known = new Set()));
    if (!known.has(other) && sameRun(one.points, other.points)) known.add(other);
    return known.has(other);
  };
  const clearOf = (entry: Entry, at: Point, width: number): boolean => {
    work.probes += 1;
    const box = labelBox(at, width);
    const reach = { left: box.left - LABEL_CLEAR, right: box.right + LABEL_CLEAR, top: box.top - LABEL_CLEAR, bottom: box.bottom + LABEL_CLEAR };
    if (cards.some(reach, () => true, CARD_AIR - LABEL_CLEAR)) return false;
    return !segments.some(reach, (item) => item.entry !== entry && !sameLine(item.entry, entry) && touches(item.a, item.b, box, LABEL_CLEAR));
  };
  // Each label's places that nothing touches, the rules' own place first and at most `PLACES` of them: the whole
  // chip's, and the folded form's (the "+" alone), which is smaller and so has more of them.
  const placesFor = (entry: Entry, width: number): Point[] => {
    const first = defaultLabel(entry.route, entry.points);
    const clear = [first, ...labelCandidates(entry.route, entry.points)].filter((at) => clearOf(entry, at, width));
    if (clear.length <= PLACES) return clear;
    return Array.from({ length: PLACES }, (_, i) => clear[Math.round((i * (clear.length - 1)) / (PLACES - 1))]!);
  };
  const wholePlaces = order.map((entry) => placesFor(entry, widthOf(entry.line.id)));
  // A line that shows no name (a plain success line), or whose chip is no wider than the "+", has nothing to fold.
  const foldable = order.map((entry) => edges.get(entry.line.id)?.when !== "success" && widthOf(entry.line.id) > PLUS_ONLY);
  const foldedPlaces = order.map((entry, index) => (foldable[index] ? placesFor(entry, PLUS_ONLY) : []));
  // A label with no place clear of the other lines, whole or folded, stays where the rules put it, and the others
  // keep clear of it if they can: that graph is counted as one with a problem left.
  const stuck = order.map((_, index) => wholePlaces[index]!.length === 0 && foldedPlaces[index]!.length === 0);
  const stuckBox = (index: number): LabelBox => labelBox(defaultLabel(order[index]!.route, order[index]!.points), widthOf(order[index]!.line.id));
  const placeBoxes = (index: number): LabelBox[] => [
    ...wholePlaces[index]!.map((at) => labelBox(at, widthOf(order[index]!.line.id))),
    ...foldedPlaces[index]!.map((at) => labelBox(at, PLUS_ONLY)),
    ...(stuck[index] ? [stuckBox(index)] : []),
  ];
  // Labels that could never touch each other are solved apart: a search that fails in one corner of the graph
  // does not make the others start again, and each group has a budget of its own.
  const parent = order.map((_, index) => index);
  const root = (index: number): number => {
    let at = index;
    while (parent[at] !== at) at = parent[at] = parent[parent[at]!]!;
    return at;
  };
  const reachable = new BoxGrid<number>(work);
  order.forEach((_, index) => placeBoxes(index).forEach((box) => reachable.add(box, index)));
  order.forEach((_, index) => {
    for (const box of placeBoxes(index)) {
      reachable.some({ left: box.left - LABEL_APART, right: box.right + LABEL_APART, top: box.top - LABEL_APART, bottom: box.bottom + LABEL_APART }, (other) => {
        if (other !== index) parent[root(other)] = root(index);
        return false;
      });
    }
  });
  const groups = new Map<number, number[]>();
  order.forEach((_, index) => groups.set(root(index), [...(groups.get(root(index)) ?? []), index]));
  const chosen: Point[] = [];
  const folds: boolean[] = order.map(() => false);
  const solved = new Set<number>();
  for (const members of groups.values()) {
    if (solveGroup(members)) members.forEach((index) => solved.add(index));
  }
  // One group's labels. `lost` is how many of them may stay where the rules put them though that place is not clear.
  function solveGroup(members: number[]): boolean {
    let boxes = new BoxGrid<true>(work);
    const mayFold = new Set<number>();
    let budget = 0;
    let spent = GROUP_STEPS;
    const taken = (box: LabelBox): boolean => boxes.some({ left: box.left - LABEL_APART, right: box.right + LABEL_APART, top: box.top - LABEL_APART, bottom: box.bottom + LABEL_APART }, () => true);
    const search = (at: number, lost: number): boolean => {
      if (at === members.length) return true;
      if (budget <= 0) return false;
      const index = members[at]!;
      const entry = order[index]!;
      if (stuck[index]) {
        chosen[index] = defaultLabel(entry.route, entry.points);
        folds[index] = false;
        return search(at + 1, lost);
      }
      const width = widthOf(entry.line.id);
      for (const place of wholePlaces[index]!) {
        if (spend() <= 0) return false;
        const box = labelBox(place, width);
        if (taken(box)) continue;
        chosen[index] = place;
        folds[index] = false;
        boxes.add(box, true);
        if (search(at + 1, lost)) return true;
        boxes.pop();
      }
      if (mayFold.has(index)) {
        for (const place of foldedPlaces[index]!) {
          if (spend() <= 0) return false;
          const box = labelBox(place, PLUS_ONLY);
          if (taken(box)) continue;
          chosen[index] = place;
          folds[index] = true;
          boxes.add(box, true);
          if (search(at + 1, lost)) return true;
          boxes.pop();
        }
      }
      if (lost > 0) {
        const place = defaultLabel(entry.route, entry.points);
        chosen[index] = place;
        folds[index] = false;
        boxes.add(labelBox(place, width), true);
        if (search(at + 1, lost - 1)) return true;
        boxes.pop();
      }
      return false;
    };
    const spend = (): number => {
      work.steps += 1;
      spent -= 1;
      return --budget;
    };
    // The labels that may fold, latest branch first: none, then the latest, then the two latest, and so on.
    const priority = members
      .filter((index) => foldable[index] && !stuck[index])
      .map((index) => ({ index, branch: rank.get(order[index]!.line.id) ?? 0, at: position.get(order[index]!.line.id) ?? 0 }))
      .sort((a, b) => b.branch - a.branch || b.at - a.at)
      .map(({ index }) => index);
    // How many of them may fold, tried in a few steps (0, 1, 2, 3, 4, 6, 8, 12 …) rather than one at a time.
    const allowances = [...new Set([...Array.from({ length: Math.min(priority.length, 4) + 1 }, (_, n) => n), ...Array.from({ length: 12 }, (_, n) => Math.round(4 * 1.5 ** (n + 1))).filter((n) => n < priority.length), priority.length])];
    for (const keepAway of [true, false]) {
      // First no label is lost: fold as few as will do. Only when no folding does, let a label stay unclear.
      for (let lost = 0; lost <= Math.min(members.length, 3); lost++) {
        for (const allowed of lost === 0 ? allowances : [priority.length]) {
          if (spent <= 0) return false;
          mayFold.clear();
          priority.slice(0, allowed).forEach((index) => mayFold.add(index));
          budget = ATTEMPT_STEPS;
          boxes = new BoxGrid<true>(work);
          if (keepAway) members.forEach((index) => stuck[index] && boxes.add(stuckBox(index), true));
          if (search(0, lost)) return true;
        }
      }
    }
    return false;
  }
  order.forEach((entry, index) => {
    if (!solved.has(index)) return;
    const at = chosen[index]!;
    const first = defaultLabel(entry.route, entry.points);
    const folded = folds[index]!;
    if (!folded && at.x === first.x && at.y === first.y) return;
    if (entry.route.kind === "straight") routes.set(entry.line.id, { kind: "straight", labelY: at.y, ...(folded ? { folded } : {}) });
    else routes.set(entry.line.id, { ...entry.route, label: at, ...(folded ? { folded } : {}) });
  });
}

/** What one placement did, for a test to count (`routeEdges`' `options.work`): steps of the search and checks of a place. */
export interface LabelWork {
  steps: number;
  probes: number;
  /** Boxes a grid read to answer a question: all of them for a linear scan, the few in nearby cells for the grid. */
  examined?: number;
}

/** The air kept between a label and a card, and the steps one try and one whole group's tries may take. */
const CARD_AIR = 1;
const ATTEMPT_STEPS = 4_000;
const GROUP_STEPS = 40_000;

/** Every card the labels keep clear of: the card itself, and for a repeat group's frame its header and its foot (the inside is where its lines run). */
function cardBoxes(definition: WorkflowDefinition): LabelBox[] {
  return definition.nodes.flatMap((node): LabelBox[] => {
    if (node.type !== REPEAT_TYPE) {
      const rect = cardRect(node);
      return [{ left: rect.x, right: rect.x + rect.width, top: rect.y, bottom: rect.y + rect.height }];
    }
    const frame = frameBox(definition, node);
    return [
      { left: frame.x, right: frame.x + frame.width, top: frame.y, bottom: frame.y + FRAME_HEADER },
      { left: frame.x, right: frame.x + frame.width, top: frame.y + frame.height - FRAME_PAD, bottom: frame.y + frame.height },
    ];
  });
}

/**
 * Boxes in a grid of cells, so asking what lies near a box reads a few cells and not every box. `pop` takes back
 * the box added last, which is how a search backs out of a place.
 */
class BoxGrid<T> {
  constructor(private readonly work?: LabelWork) {}

  private readonly cells = new Map<number, Array<{ box: LabelBox; value: T }>>();
  private readonly trail: Array<{ keys: number[]; item: { box: LabelBox; value: T } }> = [];
  private stamp = 0;
  private readonly marks = new WeakMap<object, number>();

  private keys(box: LabelBox): number[] {
    const out: number[] = [];
    for (let x = Math.floor(box.left / GRID_CELL); x <= Math.floor(box.right / GRID_CELL); x++) {
      for (let y = Math.floor(box.top / GRID_CELL); y <= Math.floor(box.bottom / GRID_CELL); y++) out.push(x * 100_003 + y);
    }
    return out;
  }

  add(box: LabelBox, value: T): void {
    const item = { box, value };
    const keys = this.keys(box);
    for (const key of keys) {
      const cell = this.cells.get(key);
      if (cell) cell.push(item);
      else this.cells.set(key, [item]);
    }
    this.trail.push({ keys, item });
  }

  pop(): void {
    const last = this.trail.pop();
    if (!last) return;
    for (const key of last.keys) this.cells.get(key)?.pop();
  }

  /** Whether `test` holds for a box that overlaps `near` grown by `air` (each box once). */
  some(near: LabelBox, test: (value: T, box: LabelBox) => boolean, air = 0): boolean {
    this.stamp += 1;
    for (const key of this.keys(near)) {
      for (const item of this.cells.get(key) ?? []) {
        if (this.marks.get(item) === this.stamp) continue;
        this.marks.set(item, this.stamp);
        if (this.work) this.work.examined = (this.work.examined ?? 0) + 1;
        const box = item.box;
        if (box.left < near.right + air && near.left < box.right + air && box.top < near.bottom + air && near.top < box.bottom + air && test(item.value, box)) return true;
      }
    }
    return false;
  }
}
const GRID_CELL = 64;

/** The most places looked at along one run of a line, however long the run: the work per label stays the same on a big graph. */
const RUN_SAMPLES = 28;

/** How many places a label is tried at: enough to cover a long line, few enough to search. */
const PLACES = 24;

/** Two lines drawn over each other (two conditions from one card to one card): neither is "another line" to the other. */
function sameRun(a: readonly Point[], b: readonly Point[]): boolean {
  return a.length === b.length && a.every((point, i) => point.x === b[i]!.x && point.y === b[i]!.y);
}

function defaultLabel(route: EdgeRoute, points: readonly Point[]): Point {
  if (route.kind === "straight") return roundedPath(points, 8, route.labelY).label;
  return route.label ?? roundedPath(points).label;
}

/** The other places on a line a label could sit, nearest the rules' own place first. */
function labelCandidates(route: EdgeRoute, points: readonly Point[]): Point[] {
  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (route.kind === "straight") {
    const from = first.y + LABEL_HALF;
    const to = last.y - LABEL_HALF;
    const at = defaultLabel(route, points).y;
    const ys: number[] = [];
    for (let y = from; y <= to; y += Math.max(2, (to - from) / (RUN_SAMPLES - 1))) ys.push(y);
    return ys.sort((a, b) => Math.abs(a - at) - Math.abs(b - at)).map((y) => ({ x: first.x, y }));
  }
  // The runs across and the lane first (a run's own middle is where its label reads best), then the verticals
  // that lead out of the card and into the next, which other lines often share.
  const runs = points.slice(1).map((point, i) => ({ a: points[i]!, b: point }));
  const across = runs.filter(({ a, b }) => a.y === b.y);
  const along = runs.filter(({ a, b }) => a.x === b.x);
  const inner = along.slice(1, -1);
  const ends = [along[0], along[along.length - 1]].filter((run): run is { a: Point; b: Point } => run !== undefined && run.a !== run.b);
  const out: Point[] = [];
  for (const run of [...across, ...inner, ...ends]) {
    const length = Math.hypot(run.b.x - run.a.x, run.b.y - run.a.y);
    const mid = { x: (run.a.x + run.b.x) / 2, y: (run.a.y + run.b.y) / 2 };
    const samples: Point[] = [];
    for (let at = LABEL_CORNER; at <= length - LABEL_CORNER; at += Math.max(4, (length - 2 * LABEL_CORNER) / (RUN_SAMPLES - 1))) {
      const t = at / length;
      samples.push({ x: run.a.x + (run.b.x - run.a.x) * t, y: run.a.y + (run.b.y - run.a.y) * t });
    }
    out.push(...samples.sort((p, q) => Math.hypot(p.x - mid.x, p.y - mid.y) - Math.hypot(q.x - mid.x, q.y - mid.y)));
  }
  return out;
}

/**
 * An SVG path through `points` with rounded corners, and where its label goes: on its first
 * run across, just before the line turns toward its target, else the middle of its one line.
 *
 * ⚠ NOT THE MIDDLE OF THE RUN. Branches of one card share the start of that run (two
 * `waiting` lines, an approval's Continue and Stop), so a label in the middle of each sat on
 * the other's line and named neither. Just before its own turn, a label names the line that
 * leaves the run there.
 */
export function roundedPath(points: readonly Point[], radius = 8, placed?: number | Point): { path: string; label: Point } {
  const straightLabelY = typeof placed === "number" ? placed : undefined;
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
  if (typeof placed === "object") return { path, label: placed };
  const across = points.findIndex((point, i) => i > 0 && point.y === points[i - 1]!.y && point.x !== points[i - 1]!.x);
  const a = across > 0 ? points[across - 1]! : first;
  const b = across > 0 ? points[across]! : last;
  if (across <= 0) return { path, label: { x: (a.x + b.x) / 2, y: straightLabelY ?? (a.y + b.y) / 2 } };
  const run = b.x - a.x;
  return { path, label: { x: b.x - Math.sign(run) * Math.min(Math.abs(run) / 2, LABEL_INSET), y: b.y } };
}
