import { crowdedCards, layoutPositions, mainPath, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { withDefaultRows } from "../src/lib/workflows/defaults";
import { autoLayout, insertBetween, moveNodes, removeNodes, setAutoLayout, setEdgeCondition, setEdgeMain, withAutoLayout } from "../src/lib/workflows/graph";
import { NODE_HEIGHT, NODE_WIDTH, roundedPath, routeEdges, routePoints } from "../src/lib/workflows/layout";
import { edgeConditionLabel } from "../src/lib/workflows/node-form";
import { HOST_DECIDERS, WORKFLOW_TEMPLATE_IDS, workflowTemplate } from "../src/lib/workflows/templates";

type Raw = Record<string, unknown>;

function parsed(raw: Raw): WorkflowDefinition {
  const result = parseWorkflow(raw);
  if (!result.ok) throw new Error(JSON.stringify(result.issues.slice(0, 5)));
  return result.definition;
}

const link = (from: string, to: string, when = "success"): Raw => ({ id: `${from}-${to}-${when}`, from, to, when });

/**
 * What a script writes for a long run: every step is followed by a test, and on the test's `true` side a
 * "check again" card that ends there; the step's own failure goes to one shared card. 32 steps, 99 cards.
 */
function generated(steps: number): Raw {
  const nodes: Raw[] = [{ id: "start", type: "trigger.manual", config: {} }, { id: "blocked", type: "notify", config: { title: "Blocked" } }, { id: "done", type: "notify", config: { title: "Done" } }];
  const edges: Raw[] = [link("start", "s1")];
  for (let i = 1; i <= steps; i++) {
    nodes.push({ id: `s${i}`, type: "notify", config: { title: `Step ${i}` } }, { id: `c${i}`, type: "condition", config: { left: "{{ nodes.start.output }}", op: "exists" } }, { id: `again${i}`, type: "notify", config: { title: `Check ${i} again` } });
    edges.push(link(`s${i}`, `c${i}`), link(`s${i}`, "blocked", "failure"), link(`c${i}`, `again${i}`, "true"), link(`c${i}`, i === steps ? "done" : `s${i + 1}`, "false"));
  }
  return { schema: WORKFLOW_SCHEMA, name: "Generated", inputs: [], layout: "auto", nodes, edges };
}

describe("[TC-PDFLOW-279] a generated graph of a hundred cards is placed with no two cards touching and no line through a card", () => {
  it("places 99 cards with a 'check again' beside every step", () => {
    const definition = parsed(generated(32));
    expect(definition.nodes.length).toBe(99);
    expect(crowdedCards(definition)).toEqual([]);
    const at = new Map(definition.nodes.map((node) => [node.id, node.position] as const));
    const routes = routeEdges(definition);
    const through: string[] = [];
    for (const edge of definition.edges) {
      const route = routes.get(edge.id);
      const from = at.get(edge.from)!;
      const to = at.get(edge.to)!;
      if (!route) {
        through.push(`${edge.id} has no route`);
        continue;
      }
      const points = routePoints(route, { x: from.x + NODE_WIDTH / 2, y: from.y + NODE_HEIGHT }, { x: to.x + NODE_WIDTH / 2, y: to.y });
      for (const [id, card] of at) {
        if (id === edge.from || id === edge.to) continue;
        const hit = points.some((point, i) => i > 0
          && Math.min(point.x, points[i - 1]!.x) < card.x + NODE_WIDTH && Math.max(point.x, points[i - 1]!.x) > card.x
          && Math.min(point.y, points[i - 1]!.y) < card.y + NODE_HEIGHT && Math.max(point.y, points[i - 1]!.y) > card.y);
        if (hit) through.push(`${edge.id} through ${id}`);
      }
    }
    expect(through).toEqual([]);
    // The main column is the longest way: start, then each step and its test.
    expect(mainPath(definition).length).toBe(1 + 32 * 2 + 1);
  });

  it("is what a 'positions given by a script, 210px beside the step' definition was not", () => {
    const definition = parsed({ ...generated(32), layout: undefined });
    const scripted = definition.nodes.map((node) => {
      const step = /^(s|c|again)(\d+)$/.exec(node.id);
      const n = step ? Number(step[2]) : 0;
      return { ...node, position: { x: step?.[1] === "again" ? 210 : 0, y: n * 120 + (step?.[1] === "c" ? 60 : 0) } };
    });
    expect(crowdedCards({ nodes: scripted }).length).toBeGreaterThan(0);
  });
});

/**
 * Every edge whose label (the chip and the "+": 96 by 36px around the label point, the larger touch size, and 6px of air) has another edge's line through it.
 * A label names the line it sits on, so it must sit where only its own line passes.
 */
function labelsOnOtherLines(definition: WorkflowDefinition): string[] {
  const at = new Map(definition.nodes.map((node) => [node.id, node.position] as const));
  const routes = routeEdges(definition);
  const drawn = definition.edges.flatMap((edge) => {
    const route = routes.get(edge.id);
    const from = at.get(edge.from);
    const to = at.get(edge.to);
    if (!route || !from || !to) return [];
    const points = routePoints(route, { x: from.x + NODE_WIDTH / 2, y: from.y + NODE_HEIGHT }, { x: to.x + NODE_WIDTH / 2, y: to.y });
    return [{ id: edge.id, points, label: roundedPath(points, 8, route.kind === "straight" ? route.labelY : undefined).label }];
  });
  const clashes: string[] = [];
  for (const one of drawn) {
    const box = { left: one.label.x - 48, right: one.label.x + 48, top: one.label.y - 24, bottom: one.label.y + 24 };
    for (const other of drawn) {
      if (other.id === one.id) continue;
      const hit = other.points.some((point, i) => i > 0
        && Math.min(point.x, other.points[i - 1]!.x) < box.right && Math.max(point.x, other.points[i - 1]!.x) > box.left
        && Math.min(point.y, other.points[i - 1]!.y) < box.bottom && Math.max(point.y, other.points[i - 1]!.y) > box.top);
      if (hit) clashes.push(`${one.id} lies on ${other.id}`);
    }
  }
  return clashes;
}

describe("[TC-PDFLOW-283] a branch's label and plus sit where only its own line passes", () => {
  const two = (): WorkflowDefinition => parsed({
    schema: WORKFLOW_SCHEMA, name: "Two", inputs: [], layout: "auto",
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "c", type: "condition", config: { left: "{{ nodes.start.output }}", op: "exists" } },
      { id: "short", type: "delay", config: { ms: 1000 } },
      { id: "long1", type: "delay", config: { ms: 1000 } },
      { id: "long2", type: "delay", config: { ms: 1000 } },
    ],
    edges: [link("start", "c"), link("c", "short", "true"), link("c", "long1", "false"), link("long1", "long2")],
  });
  const three = (): WorkflowDefinition => parsed({
    schema: WORKFLOW_SCHEMA, name: "Three", inputs: [], layout: "auto",
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "ask", type: "approval", config: { title: "Which?", options: [{ id: "a1", label: "A" }, { id: "a2", label: "B" }, { id: "a3", label: "C" }] } },
      { id: "x1", type: "notify", config: { title: "1" } },
      { id: "x2", type: "notify", config: { title: "2" } },
      { id: "x3", type: "notify", config: { title: "3" } },
    ],
    edges: [link("start", "ask"), link("ask", "x1", "a1"), link("ask", "x2", "a2"), link("ask", "x3", "a3")],
  });

  it("holds for a two-way condition, for an approval with three answers and for the generated graph", () => {
    expect(labelsOnOtherLines(two())).toEqual([]);
    expect(labelsOnOtherLines(three())).toEqual([]);
    expect(labelsOnOtherLines(parsed(generated(32)))).toEqual([]);
  });

  it("puts the straight branch's label below the point where its siblings leave", () => {
    const definition = two();
    const routes = routeEdges(definition);
    const straight = routes.get("c-long1-false");
    const sideways = routes.get("c-short-true");
    expect(straight?.kind).toBe("straight");
    expect(sideways?.kind).toBe("step");
    if (straight?.kind !== "straight" || sideways?.kind !== "step") return;
    expect(straight.labelY).toBeGreaterThanOrEqual(sideways.y + 16);
  });

  it("gives the farther branch the higher row, so its line passes over the nearer one's label", () => {
    const routes = routeEdges(three());
    const near = routes.get("ask-x2-a2");
    const far = routes.get("ask-x3-a3");
    expect(near?.kind).toBe("step");
    expect(far?.kind).toBe("step");
    if (near?.kind !== "step" || far?.kind !== "step") return;
    expect(far.y).toBeLessThan(near.y);
  });
});

describe("[TC-PDFLOW-301] a claim step's branches, tidied, keep their labels clear of each other and of every other line", () => {
  /**
   * The graph the claims browser check tidies (`pdmux-workflow-claims.ui.spec.ts`), where a claim's
   * "When nothing overlaps" once sat on the line of "When it overlaps": the claim's straight branch
   * to a check, and its other branch to a release, around the check when the check also leads there.
   */
  const claimGraph = (more: Raw[] = [], nodes: Raw[] = []): WorkflowDefinition => autoLayout(parsed({
    schema: WORKFLOW_SCHEMA, name: "Claims", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {} },
      { id: "ask", type: "approval", config: { title: "Start the fix?", options: [{ id: "ship", label: "Start" }, { id: "hold", label: "Hold" }] } },
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "PD-7", paths: ["src/**"], stage: "review" } },
      { id: "look", type: "claim.check", config: {} },
      { id: "drop", type: "claim.release", config: {} },
      ...nodes,
    ],
    edges: [link("start", "ask"), link("ask", "pick", "ship"), link("pick", "claim"), link("claim", "look", "clear"), link("claim", "drop", "overlap"), ...more],
  }));

  /** A chip's width for its words (12px text: a Hangul syllable 12px, anything else 7px), its padding, and its "+"; 36px high, the touch size. */
  const chipWidth = (words: string): number => [...words].reduce((sum, ch) => sum + (ch.codePointAt(0)! >= 0x1100 ? 12 : 7), 0) + 48;
  const PLUS_ONLY = 36;

  function labelBoxes(definition: WorkflowDefinition, catalog: typeof english) {
    const at = new Map(definition.nodes.map((node) => [node.id, node] as const));
    const routes = routeEdges(definition);
    return definition.edges.flatMap((edge) => {
      const route = routes.get(edge.id);
      const from = at.get(edge.from);
      const to = at.get(edge.to);
      if (!route || !from || !to) return [];
      const points = routePoints(route, { x: from.position.x + NODE_WIDTH / 2, y: from.position.y + NODE_HEIGHT }, { x: to.position.x + NODE_WIDTH / 2, y: to.position.y });
      const label = roundedPath(points, 8, route.kind === "straight" ? route.labelY : route.label).label;
      // A success line shows only its "+"; a branch shows its words and the "+".
      const words = edge.when === "success" ? "" : edgeConditionLabel(from, edge.when, catalog.workflows);
      const width = words ? chipWidth(words) : PLUS_ONLY;
      return [{ id: edge.id, points, label, box: { left: label.x - width / 2, right: label.x + width / 2, top: label.y - 18, bottom: label.y + 18 } }];
    });
  }

  /** The three rules: no two labels overlap, no other line crosses a label, and the label lies on its own line. */
  function problems(definition: WorkflowDefinition): string[] {
    const found: string[] = [];
    for (const catalog of [english, korean]) {
      const drawn = labelBoxes(definition, catalog as typeof english);
      for (const one of drawn) {
        const onOwn = one.points.some((point, i) => i > 0
          && Math.min(point.x, one.points[i - 1]!.x) - 0.5 <= one.label.x && one.label.x <= Math.max(point.x, one.points[i - 1]!.x) + 0.5
          && Math.min(point.y, one.points[i - 1]!.y) - 0.5 <= one.label.y && one.label.y <= Math.max(point.y, one.points[i - 1]!.y) + 0.5);
        if (!onOwn) found.push(`${one.id}'s label is off its line`);
        for (const other of drawn) {
          if (other.id === one.id) continue;
          const crossed = other.points.some((point, i) => i > 0
            && Math.min(point.x, other.points[i - 1]!.x) < one.box.right && Math.max(point.x, other.points[i - 1]!.x) > one.box.left
            && Math.min(point.y, other.points[i - 1]!.y) < one.box.bottom && Math.max(point.y, other.points[i - 1]!.y) > one.box.top);
          if (crossed) found.push(`${other.id} crosses ${one.id}'s label`);
          const covers = one.id < other.id && one.box.left < other.box.right && other.box.left < one.box.right && one.box.top < other.box.bottom && other.box.top < one.box.bottom;
          if (covers) found.push(`${one.id}'s label covers ${other.id}'s`);
        }
      }
    }
    return found;
  }

  it("the claim's two branches", () => {
    const definition = claimGraph();
    expect(routeEdges(definition).get("claim-look-clear")?.kind).toBe("straight");
    expect(problems(definition)).toEqual([]);
  });

  it("check, then release: the overlap branch goes around the check", () => {
    const definition = claimGraph([link("look", "drop")]);
    const routes = routeEdges(definition);
    expect(routes.get("claim-look-clear")?.kind).toBe("straight");
    expect(routes.get("claim-drop-overlap")?.kind).toBe("detour");
    expect(problems(definition)).toEqual([]);
  });

  it.each(HOST_DECIDERS)("[TC-PDWEB-550] the template that chooses its host, by %s: one column, with the two ways past the decision beside it", (decides) => {
    const definition = workflowTemplate("chooseHost", english.workflows.templates, "en", undefined, { decides, hostId: "11111111-1111-4111-8111-111111111111" });
    expect(mainPath(definition)).toEqual(["start", "look", "decide", "pick", "launch", "ask", "wait", "tell", "release"]);
  });

  it("with a third branch, the claim's failure, to a notice", () => {
    const definition = claimGraph([link("look", "drop"), link("claim", "tell", "failure")], [{ id: "tell", type: "notify", config: { title: "Claim failed" } }]);
    expect(problems(definition)).toEqual([]);
  });
});

describe("[TC-PDFLOW-280] the templates' main paths are the ones the first-branch rule gave", () => {
  const expected: Record<string, string[]> = {
    blank: ["start"],
    issueEndToEnd: ["start", "find", "pick", "read", "claim", "launch", "tries", "ask", "ship", "update"],
    issueDelivery: ["schedule", "find", "pick", "read", "place", "folder", "triage", "take", "launch", "plans", "works", "keep", "ship", "stop", "verify", "finish", "clear", "tellOpened"],
    release: ["schedule", "look", "commits", "deployTest", "checkTest", "approve", "deployProduction", "checkProduction", "record", "tidy", "tellReleased"],
    githubIssues: ["schedule", "find", "gate", "pick", "tag", "launch", "ask", "wait", "review", "finish", "release"],
    jiraIssues: ["schedule", "find", "gate", "pick", "tag", "launch", "ask", "wait", "review", "finish", "release"],
    issueToSession: ["issue", "pick", "launch", "ask", "wait", "review", "release"],
    alertInvestigation: ["alert", "pick", "launch", "ask", "wait", "tell", "release"],
    chooseHost: ["start", "look", "decide", "pick", "launch", "ask", "wait", "tell", "release"],
    scheduledCheck: ["schedule", "pick", "check", "release", "ok", "tell"],
    approveThenCommand: ["start", "ask", "pick", "run", "release"],
  };
  for (const id of WORKFLOW_TEMPLATE_IDS) {
    it(`${id}: ${expected[id]?.join(" ")}`, () => {
      expect(mainPath(workflowTemplate(id, english.workflows.templates))).toEqual(expected[id]);
    });
  }
});

describe("[TC-PDWEB-233] the editor counts cards that touch or overlap, and arranges itself when asked", () => {
  const chain = (): WorkflowDefinition => parsed({
    schema: WORKFLOW_SCHEMA, name: "Chain", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 128 } },
      { id: "release", type: "lease.release", config: {}, position: { x: 0, y: 256 } },
    ],
    edges: [link("start", "pick"), link("pick", "release")],
  });
  const at = (definition: WorkflowDefinition, id: string): { x: number; y: number } => definition.nodes.find((node) => node.id === id)!.position;

  it("counts a card that touches or overlaps another, and not one a pixel away", () => {
    const base = chain();
    expect(crowdedCards(base)).toEqual([]);
    // 64px below the first card's bottom edge (the layout's row gap): clear.
    expect(crowdedCards(moveNodes(base, new Map([["pick", { x: 0, y: NODE_HEIGHT + 1 }]])))).toEqual([]);
    // Sharing an edge: touching.
    expect(crowdedCards(moveNodes(base, new Map([["pick", { x: 0, y: NODE_HEIGHT }]])))).toEqual(["start", "pick"]);
    // Sharing a corner, and side by side with no gap.
    expect(crowdedCards(moveNodes(base, new Map([["pick", { x: NODE_WIDTH, y: NODE_HEIGHT }]])))).toEqual(["start", "pick"]);
    expect(crowdedCards(moveNodes(base, new Map([["pick", { x: NODE_WIDTH + 1, y: 0 }]])))).toEqual([]);
    // Overlapping, three cards in a pile.
    expect(crowdedCards(moveNodes(base, new Map([["pick", { x: 10, y: 10 }], ["release", { x: 20, y: 20 }]])))).toHaveLength(3);
  });

  it("a workflow that arranges itself is placed again after an insert and after a removal, by the one rule", () => {
    const auto = setAutoLayout(chain(), true);
    expect(auto.layout).toBe("auto");
    const inserted = insertBetween(auto, "start-pick-success", "notify")!;
    const filled = { ...inserted.definition, nodes: inserted.definition.nodes.map((node) => (node.id === inserted.id ? { ...node, config: { title: "Hi" } } : node)) };
    const placed = withAutoLayout(filled);
    expect(crowdedCards(placed)).toEqual([]);
    expect(placed.nodes.map((node) => node.position)).toEqual(autoLayout(placed).nodes.map((node) => node.position));
    // Same cards the server's parser would place for the same graph.
    const server = parsed({ ...placed, nodes: placed.nodes.map(({ position: _position, ...node }) => node) });
    expect(server.nodes.map((node) => node.position)).toEqual(placed.nodes.map((node) => node.position));
    const removed = withAutoLayout(removeNodes(placed, [inserted.id]));
    expect(removed.nodes.map((node) => node.id)).toEqual(["start", "pick", "release"]);
    expect(at(removed, "release").y).toBeLessThan(at(placed, "release").y);
  });

  it("turning it off keeps the cards where they are and drops the key; a plain workflow is left alone", () => {
    const auto = setAutoLayout(chain(), true);
    const off = setAutoLayout(auto, false);
    expect("layout" in off).toBe(false);
    expect(off.nodes.map((node) => node.position)).toEqual(auto.nodes.map((node) => node.position));
    const plain = moveNodes(chain(), new Map([["pick", { x: 500, y: 7 }]]));
    expect(withAutoLayout(plain)).toBe(plain);
  });

  it("marks one edge a node's main path and clears the others from that node; a failure edge cannot be", () => {
    const base = parsed({
      schema: WORKFLOW_SCHEMA, name: "Two", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 128 } },
        { id: "a", type: "notify", config: { title: "a" }, position: { x: 0, y: 256 } },
        { id: "b", type: "notify", config: { title: "b" }, position: { x: 300, y: 256 } },
      ],
      edges: [link("start", "pick"), link("pick", "a"), link("pick", "b", "failure")],
    });
    const marked = setEdgeMain(base, "pick-a-success", true);
    expect(marked.edges.map((edge) => edge.main)).toEqual([undefined, true, undefined]);
    const moved = setEdgeMain({ ...marked, edges: [...marked.edges, { id: "x", from: "pick", to: "b", when: "success" }] }, "x", true);
    expect(moved.edges.filter((edge) => edge.from === "pick").map((edge) => [edge.id, edge.main])).toEqual([["pick-a-success", undefined], ["pick-b-failure", undefined], ["x", true]]);
    expect(setEdgeMain(base, "pick-b-failure", true)).toBe(base);
    expect(setEdgeMain(marked, "pick-a-success", false).edges.some((edge) => edge.main)).toBe(false);
    expect(parseWorkflow(marked).ok).toBe(true);
  });

  it("[TC-PDFLOW-290] a marked edge that becomes a failure edge loses the mark, so the definition still parses", () => {
    const base = parsed({
      schema: WORKFLOW_SCHEMA, name: "Two", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 128 } },
        { id: "a", type: "notify", config: { title: "a" }, position: { x: 0, y: 256 } },
      ],
      edges: [link("start", "pick"), link("pick", "a")],
    });
    const marked = setEdgeMain(base, "pick-a-success", true);
    const failing = setEdgeCondition(marked, "pick-a-success", "failure");
    expect(failing.edges[1]!.main).toBeUndefined();
    expect(failing.edges[1]!.when).toBe("failure");
    const result = parseWorkflow(failing);
    expect(result.ok || result.issues.map((issue) => issue.code)).toBe(true);
    // Another change of condition keeps the mark.
    expect(setEdgeCondition(marked, "pick-a-success", "success").edges[1]!.main).toBe(true);
  });

  it("[TC-PDFLOW-291] inserting a step on a marked edge keeps the mark on the half that leaves the source", () => {
    const base = parsed({
      schema: WORKFLOW_SCHEMA, name: "Two", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 128 } },
        { id: "a", type: "notify", config: { title: "a" }, position: { x: 0, y: 256 } },
      ],
      edges: [link("start", "pick"), { ...link("pick", "a"), main: true }],
    });
    const inserted = insertBetween(base, "pick-a-success", "notify")!;
    const leaving = inserted.definition.edges.filter((edge) => edge.from === "pick");
    expect(leaving.map((edge) => [edge.to, edge.main])).toEqual([[inserted.id, true]]);
    expect(inserted.definition.edges.filter((edge) => edge.from === inserted.id).map((edge) => edge.main)).toEqual([undefined]);
  });

  it("[TC-PDFLOW-294] the editor places an arranged workflow again after an edit the canvas does not make: defaults and an approval's answer order", () => {
    const base = parsed({
      schema: WORKFLOW_SCHEMA, name: "Ask", inputs: [], layout: "auto",
      nodes: [
        { id: "start", type: "trigger.manual", config: {} },
        { id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }, { id: "stop", label: "Stop" }] } },
        { id: "a", type: "notify", config: { title: "a" } },
        { id: "b", type: "notify", config: { title: "b" } },
        { id: "c", type: "notify", config: { title: "c" } },
        { id: "blocked", type: "notify", config: { title: "Blocked" } },
      ],
      edges: [link("start", "ask"), link("ask", "a", "go"), link("ask", "b", "stop"), link("b", "c")],
      defaults: { any: { failure: "blocked" } },
    });
    const editor = new WorkflowEditor(base);
    const same = (): void => expect(editor.draft.nodes.map((node) => node.position)).toEqual(editor.draft.nodes.map((node) => layoutPositions(editor.draft).get(node.id)));
    same();
    // The answer order: `stop` first makes the longer side the go-ahead of the approval.
    const before = editor.draft.nodes.map((node) => node.position);
    const reordered = { ...editor.draft, nodes: editor.draft.nodes.map((node) => (node.id === "ask" ? { ...node, config: { ...node.config, options: [{ id: "stop", label: "Stop" }, { id: "go", label: "Go" }] } } : node)) };
    editor.apply(reordered);
    expect(editor.draft.nodes.map((node) => node.position)).not.toEqual(before);
    same();
    // The defaults: where a failure goes by default changes where the target sits.
    const moved = editor.draft.nodes.map((node) => node.position);
    editor.apply(withDefaultRows(editor.draft, []));
    expect(editor.draft.nodes.map((node) => node.position)).not.toEqual(moved);
    same();
    // A workflow that does not arrange itself is left as it was handed in.
    const plain = new WorkflowEditor(moveNodes(setAutoLayout(base, false), new Map([["a", { x: 900, y: 3 }]])));
    const hand = plain.draft;
    plain.apply({ ...hand, name: "Renamed" });
    expect(plain.draft.nodes.map((node) => node.position)).toEqual(hand.nodes.map((node) => node.position));
  });

  it("has its words in both languages, and Korean joins none with a middle dot", () => {
    for (const catalog of [english, korean]) {
      for (const text of [catalog.workflows.editor.arrangedNote, catalog.workflows.editor.crowdedNote, catalog.workflows.editor.edgeMain, catalog.workflows.settings.layoutAuto, catalog.workflows.settings.layoutAutoHelp]) {
        expect(text.length).toBeGreaterThan(0);
      }
      expect(catalog.workflows.editor.crowdedNote).toContain("{count}");
    }
    for (const text of [korean.workflows.editor.arrangedNote, korean.workflows.editor.crowdedNote, korean.workflows.editor.edgeMain, korean.workflows.settings.layoutAuto, korean.workflows.settings.layoutAutoHelp]) {
      expect(text).not.toContain("·");
    }
  });
});
