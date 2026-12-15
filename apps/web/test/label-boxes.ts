import { boxesOf, cardRect, type WorkflowDefinition } from "@pdmux/core";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { edgeConditionLabel } from "../src/lib/workflows/node-form";
import { chipWidth, NODE_HEIGHT, NODE_WIDTH, roundedPath, routeEdges, routePoints, type EdgeRoute } from "../src/lib/workflows/layout";

/**
 * The label boxes of a drawn graph, as the three rules read them: no two boxes closer than 4px, no other line
 * through a box (nor within 2px of one), and a label on a stretch only its own line uses. A chip's size is the
 * pointer's: 36px high with a touch, 24px with a mouse, and wide enough for the words in either language
 * (a Hangul syllable 12px, anything else 7px, plus padding and the "+").
 */
export type Pointer = "mouse" | "touch";
export type Catalog = typeof english;

export interface Drawn {
  id: string;
  route: EdgeRoute;
  points: Array<{ x: number; y: number }>;
  label: { x: number; y: number };
  words: string;
  /** Drawn as the "+" alone (or a dot), the name kept for the tooltip and the reveal. */
  folded: boolean;
}

export function drawnLabels(definition: WorkflowDefinition, catalog: Catalog, clearLabels = true): Drawn[] {
  const at = new Map(definition.nodes.map((node) => [node.id, node] as const));
  const routes = routeEdges(definition, (edge) => edgeConditionLabel(at.get(edge.from), edge.when, catalog.workflows), { clearLabels });
  // A line ends where the router ends it: on a card, or on a repeat group's frame (its foot, its head), not on the frame's own card.
  const rects = boxesOf(definition);
  return definition.edges.flatMap((edge) => {
    const route = routes.get(edge.id);
    const from = at.get(edge.from);
    const to = at.get(edge.to);
    if (!route || !from || !to) return [];
    const out = rects.get(from.id) ?? cardRect(from);
    const into = rects.get(to.id) ?? cardRect(to);
    const points = routePoints(route, { x: out.x + out.width / 2, y: out.y + out.height }, { x: into.x + into.width / 2, y: into.y });
    const label = roundedPath(points, 8, route.kind === "straight" ? route.labelY : route.label).label;
    const words = edge.when === "success" ? "" : edgeConditionLabel(from, edge.when, catalog.workflows);
    return [{ id: edge.id, route, points, label, words, folded: route.folded === true }];
  });
}

const sizeOf = (words: string, pointer: Pointer, folded = false): { width: number; half: number } => {
  const touch = pointer === "touch";
  const plus = touch ? 36 : 24;
  const width = words && !folded ? chipWidth(words) - (touch ? 0 : 8) : plus;
  return { width, half: plus / 2 };
};

const crossesBox = (a: { x: number; y: number }, b: { x: number; y: number }, box: { left: number; right: number; top: number; bottom: number }, air: number): boolean =>
  Math.min(a.x, b.x) < box.right + air && Math.max(a.x, b.x) > box.left - air && Math.min(a.y, b.y) < box.bottom + air && Math.max(a.y, b.y) > box.top - air;

/** Every way the labels of `definition` break the rules, under both catalogs and both pointers; `scope` limits them to some lines (those inside one repeat frame). */
export function labelProblems(definition: WorkflowDefinition, pointers: readonly Pointer[] = ["mouse", "touch"], scope?: ReadonlySet<string>, clearLabels = true): string[] {
  const found = new Set<string>();
  for (const [name, catalog] of [["en", english], ["ko", korean]] as const) {
    const drawn = drawnLabels(definition, catalog, clearLabels).filter((one) => !scope || scope.has(one.id));
    for (const pointer of pointers) {
      const boxes = drawn.map((one) => {
        const { width, half } = sizeOf(one.words, pointer, one.folded);
        return { one, box: { left: one.label.x - width / 2, right: one.label.x + width / 2, top: one.label.y - half, bottom: one.label.y + half } };
      });
      for (const { one, box } of boxes) {
        const where = `${name}/${pointer}`;
        // A label is never drawn over a card: not its own line's source or target, nor any other.
        for (const node of definition.nodes) {
          if (node.type === "repeat") continue;
          const left = node.position.x;
          const top = node.position.y;
          if (box.left < left + NODE_WIDTH && left < box.right && box.top < top + NODE_HEIGHT && top < box.bottom) found.add(`${where}: ${one.id}'s label is on card ${node.id}`);
        }
        const onOwn = one.points.some((point, i) => i > 0
          && Math.min(point.x, one.points[i - 1]!.x) - 0.5 <= one.label.x && one.label.x <= Math.max(point.x, one.points[i - 1]!.x) + 0.5
          && Math.min(point.y, one.points[i - 1]!.y) - 0.5 <= one.label.y && one.label.y <= Math.max(point.y, one.points[i - 1]!.y) + 0.5);
        if (!onOwn) found.add(`${where}: ${one.id}'s label is off its line`);
        for (const other of boxes) {
          if (other.one.id === one.id) continue;
          const sameRun = other.one.points.length === one.points.length && other.one.points.every((point, i) => point.x === one.points[i]!.x && point.y === one.points[i]!.y);
          if (!sameRun && other.one.points.some((point, i) => i > 0 && crossesBox(other.one.points[i - 1]!, point, box, 0))) found.add(`${where}: ${other.one.id} crosses ${one.id}'s label`);
          // No other line on the stretch the label sits on: within a pixel of the label's own point.
          if (!sameRun && other.one.points.some((point, i) => i > 0 && crossesBox(other.one.points[i - 1]!, point, { left: one.label.x, right: one.label.x, top: one.label.y, bottom: one.label.y }, 1))) found.add(`${where}: ${other.one.id} runs through ${one.id}'s label point`);
          if (one.id < other.one.id && box.left < other.box.right + 4 && other.box.left < box.right + 4 && box.top < other.box.bottom + 4 && other.box.top < box.bottom + 4) found.add(`${where}: ${one.id}'s label is within 4px of ${other.one.id}'s`);
        }
      }
    }
  }
  return [...found];
}
