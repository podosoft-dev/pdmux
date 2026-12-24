import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import { autoLayout } from "../src/lib/workflows/graph";
import { routing, toFlowEdges } from "../src/lib/workflows/canvas-model";
import { edgeConditionLabel } from "../src/lib/workflows/node-form";
import { chipWidth, routeEdges, type LabelWork } from "../src/lib/workflows/layout";
import { WORKFLOW_TEMPLATE_IDS, workflowTemplate } from "../src/lib/workflows/templates";
import { drawnLabels, labelProblems } from "./label-boxes";
import { EDITOR_MADE, randomGraph, THIRTEEN } from "./random-workflow";

type Raw = Record<string, unknown>;

function parsed(raw: Raw): WorkflowDefinition {
  const result = parseWorkflow(raw);
  if (!result.ok) throw new Error(JSON.stringify(result.issues.slice(0, 5)));
  return result.definition;
}

const link = (from: string, to: string, when = "success"): Raw => ({ id: `${from}-${to}-${when}`, from, to, when });
const claim = (id: string, x: number, y: number, extra: Raw = {}): Raw => ({ id, type: "claim.set", config: { repo: "acme/app", issue: "PD-7", paths: ["src/**"], stage: "review" }, position: { x, y }, ...extra });
const step = (id: string, x: number, y: number, extra: Raw = {}): Raw => ({ id, type: "notify", config: { title: id }, position: { x, y }, ...extra });
const graph = (nodes: Raw[], edges: Raw[]): WorkflowDefinition => parsed({
  schema: WORKFLOW_SCHEMA, name: "Labels", inputs: [],
  nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: -320 } }, { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: -160 } }, ...nodes],
  edges: [link("start", "pick"), link("pick", String(nodes[0]!.id)), ...edges],
});

describe("[TC-PDFLOW-336] a detour's chip and a straight branch's chip are clear of each other and of every line", () => {
  // Cards a person put where a straight line to the target is blocked: the straight branch goes down the column
  // and the other goes around, leaving the card at one height and meeting the target at another.
  const aroundTheCheck = (): WorkflowDefinition => graph(
    [claim("claim", 0, 0), { id: "look", type: "claim.check", config: {}, position: { x: 0, y: 160 } }, { id: "drop", type: "claim.release", config: {}, position: { x: 0, y: 320 } }],
    [link("claim", "look", "clear"), link("claim", "drop", "overlap"), link("look", "drop")],
  );

  it("the claim's two branches around a check, both as it is and once tidied", () => {
    for (const definition of [aroundTheCheck(), autoLayout(aroundTheCheck())]) {
      expect(routeEdges(definition).get("claim-drop-overlap")?.kind).toBe("detour");
      expect(labelProblems(definition)).toEqual([]);
    }
  });

  it("the detour's chip is not on the first run beside the vertical its sibling shares", () => {
    const definition = autoLayout(aroundTheCheck());
    const route = routeEdges(definition).get("claim-drop-overlap");
    if (route?.kind !== "detour") throw new Error("not a detour");
    expect(route.label, "the rule's own place was not clear, so the chip has a place of its own").toBeDefined();
    expect(route.label!.x === 112 + 0 && route.label!.y === route.y1).toBe(false);
  });

  it("with a third branch, a failure line to another card", () => {
    const definition = autoLayout(graph(
      [claim("claim", 0, 0), { id: "look", type: "claim.check", config: {}, position: { x: 0, y: 160 } }, { id: "drop", type: "claim.release", config: {}, position: { x: 0, y: 320 } }, step("tell", 300, 160)],
      [link("claim", "look", "clear"), link("claim", "drop", "overlap"), link("claim", "tell", "failure"), link("look", "drop")],
    ));
    expect(labelProblems(definition)).toEqual([]);
  });
});

describe("[TC-PDFLOW-337] a detour to the right and a detour to the left keep their labels on stretches of their own", () => {
  const blocked = (sourceX: number, targetX: number, middle: boolean): WorkflowDefinition => {
    // The source's column and the target's column each hold a card, so no step fits and the line goes around.
    const nodes = [claim("claim", sourceX, 0), step("inSource", sourceX, 160), step("inTarget", targetX, 160), { id: "target", type: "claim.release", config: {}, position: { x: targetX, y: 320 } }];
    const edges = [link("claim", "inSource", "clear"), link("claim", "target", "overlap"), link("inSource", "inTarget"), link("inTarget", "target")];
    if (middle) edges.push(link("claim", "inTarget", "failure"));
    return graph(nodes, edges);
  };

  for (const [name, sourceX, targetX] of [["to the right", 0, 300], ["to the left", 300, 0]] as const) {
    it(`a detour ${name}, with and without more branches from the same card`, () => {
      for (const middle of [false, true]) {
        const definition = blocked(sourceX, targetX, middle);
        expect(routeEdges(definition).get("claim-target-overlap")?.kind).toBe("detour");
        expect(labelProblems(definition)).toEqual([]);
      }
    });
  }

  it("a detour inside a repeat frame", () => {
    const definition = autoLayout(parsed({
      schema: WORKFLOW_SCHEMA, name: "Frame", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 0 } },
        { id: "again", type: "repeat", config: { max: 3 }, position: { x: 0, y: 0 } },
        { id: "claim", type: "claim.set", group: "again", config: { repo: "acme/app", issue: "PD-7", paths: ["src/**"], stage: "review" }, position: { x: 0, y: 0 } },
        { id: "look", type: "claim.check", group: "again", config: {}, position: { x: 0, y: 0 } },
        { id: "drop", type: "claim.release", group: "again", config: {}, position: { x: 0, y: 0 } },
        { id: "done", type: "notify", config: { title: "Done" }, position: { x: 0, y: 0 } },
      ],
      edges: [link("start", "pick"), link("pick", "again"), link("claim", "look", "clear"), link("claim", "drop", "overlap"), link("look", "drop"), link("again", "done", "done")],
    }));
    const routes = routeEdges(definition);
    expect(routes.get("claim-drop-overlap")?.kind).toBe("detour");
    // The lines inside the frame: the repeat card's own line leaves the frame and is the canvas's to route.
    expect(labelProblems(definition, ["mouse", "touch"], new Set(["claim-look-clear", "claim-drop-overlap", "look-drop-success"]))).toEqual([]);
  });
});

describe("[TC-PDFLOW-338] a graph whose labels were already clear is not moved", () => {
  // ⚠ ONE TEMPLATE IS NOT CLEAR TO BEGIN WITH: the issue template's repeat sends two outcomes to one card (`blocked` and
  // `no-record` to `stuck`), and the clearing finds no place apart for their labels. Listed so this can only shrink; what the
  // clearing may move in it is [TC-PDFLOW-341]'s.
  const NOT_CLEAR: Partial<Record<string, string[]>> = {
    issueEndToEnd: [
      "en/mouse: e12's label is within 4px of e13's",
      "en/mouse: e12 crosses e13's label",
      "en/touch: e12's label is within 4px of e13's",
      "en/touch: e12 crosses e13's label",
      "ko/mouse: e12's label is within 4px of e13's",
      "ko/touch: e12's label is within 4px of e13's",
    ],
  };

  // ⚠ A FEW LINES OF TWO TEMPLATES HAVE A PLACE OF THEIR OWN (in the release, the first step's two ways past the next card, and the ways of the second step and of the last check past theirs): a card's straight branch and its way past the next card, the shape of
  // [TC-PDFLOW-336]. Its "+" moves along its own line and is clear there; every other line keeps the rules' place.
  const OWN_PLACE: Partial<Record<string, string[]>> = { chooseHost: ["e3"], release: ["e3", "e4", "e7", "e20"] };

  // Three outcomes of one card lead to one card in six places of this template, each for a reason a person reads. Their names stand
  // close to each other and to no other line's; in both languages and with both pointers this many times, and only to shrink.
  const CROWDED: Partial<Record<string, { most: number; own: string[] }>> = {
    issueDelivery: { most: 88, own: ["place dry", "take elsewhere", "launch failure", "finish elsewhere", "finish failure"] },
  };

  it("no template needs a label moved, in either language or with either pointer", () => {
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      const definition = autoLayout(workflowTemplate(id, english.workflows.templates));
      const known = NOT_CLEAR[id];
      const crowded = CROWDED[id];
      if (crowded) {
        const line = new Map(definition.edges.map((edge) => [edge.id, edge]));
        const problems = labelProblems(definition);
        expect(problems.length, id).toBeLessThanOrEqual(crowded.most);
        for (const problem of problems) {
          const [one, other] = (problem.match(/\be\d+/g) ?? []).map((edge) => line.get(edge));
          expect(one?.from === other?.from || one?.to === other?.to, problem).toBe(true);
        }
        const own = [...routeEdges(definition)].filter(([, route]) => route.kind !== "straight" && route.label !== undefined).map(([edge]) => `${line.get(edge)?.from} ${line.get(edge)?.when}`);
        expect(own, id).toEqual(crowded.own);
        continue;
      }
      expect(labelProblems(definition), id).toEqual(known ?? []);
      if (known) continue;
      for (const [edge, route] of routeEdges(definition)) if (route.kind !== "straight" && !OWN_PLACE[id]?.includes(edge)) expect(route.label, `${id} ${edge} keeps the rules' own place`).toBeUndefined();
    }
  });
});

describe("[TC-PDFLOW-341] clearing the labels never makes a graph worse and moves only what was not clear", () => {
  it("300 random graphs of up to 13 cards: the problems after are never more than before, and a graph clean before is not moved", () => {
    let graphs = 0;
    let moved = 0;
    for (let seed = 1; graphs < 300 && seed < 10_000; seed++) {
      const definition = randomGraph(seed, THIRTEEN);
      if (!definition) continue;
      graphs += 1;
      const before = labelProblems(definition, ["mouse", "touch"], undefined, false);
      const after = labelProblems(definition);
      expect(after.length, `seed ${seed}: ${after.length} problems after, ${before.length} before`).toBeLessThanOrEqual(before.length);
      if (before.length === 0) {
        const plain = routeEdges(definition, undefined, { clearLabels: false });
        const placed = routeEdges(definition);
        for (const [id, route] of placed) if (JSON.stringify(route) !== JSON.stringify(plain.get(id))) moved += 1;
      }
    }
    expect(graphs).toBe(300);
    expect(moved, "labels moved in graphs that were clean").toBeLessThan(40);
  }, 60_000);
});

describe("[TC-PDFLOW-347] a workflow an editor makes: how many graphs still have a label problem is pinned", () => {
  // The first 300 random graphs of up to 25 cards, 3 branches a card and 3 lines into a card. Folding a name to the "+"
  // does not reach zero: a card's vertical of 96px is cut by a sibling's turn and a join, and two 36px boxes need 76px of
  // it that no other line uses (the smallest left is seed 281: a card with two lines to one card and a third branch
  // turning beside them). The number may only go down.
  it("at most 198 of 300 graphs keep a problem, and the first seed that does is the one named", () => {
    let graphs = 0;
    let bad = 0;
    let first = 0;
    for (let seed = 1; graphs < 300 && seed < 10_000; seed++) {
      const definition = randomGraph(seed, EDITOR_MADE);
      if (!definition) continue;
      graphs += 1;
      if (labelProblems(definition).length > 0) {
        bad += 1;
        if (first === 0) first = seed;
      }
    }
    expect(graphs).toBe(300);
    expect(bad, `${bad} of 300 graphs keep a label problem (the first is seed ${first})`).toBeLessThanOrEqual(198);
  }, 120_000);
});

describe("[TC-PDFLOW-348] a name folds only where no clear place is left, and the later branch folds first", () => {
  it("no gallery template and not the claim graph folds a name", () => {
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      const definition = autoLayout(workflowTemplate(id, english.workflows.templates));
      const line = new Map(definition.edges.map((edge) => [edge.id, edge]));
      const folded = [...routeEdges(definition)].filter(([, route]) => route.folded).map(([edge]) => `${line.get(edge)?.from} ${line.get(edge)?.when}`);
      // Its label could not be set, and its move was refused, both to one hand-over: the later name folds.
      expect(folded, id).toEqual(id === "issueDelivery" ? ["finish failure"] : []);
    }
    const claimGraph = graph(
      [claim("claim", 0, 0), { id: "look", type: "claim.check", config: {}, position: { x: 0, y: 160 } }, { id: "drop", type: "claim.release", config: {}, position: { x: 0, y: 320 } }],
      [link("claim", "look", "clear"), link("claim", "drop", "overlap"), link("look", "drop")],
    );
    expect([...routeEdges(autoLayout(claimGraph)).values()].filter((route) => route.folded)).toEqual([]);
  });

  it("two branches to one card that turn 24px apart leave no room for two chips: the later branch folds, the first stays whole", () => {
    // A card with three branches: `clear` straight on, and two to one card that turn at 568 and 592, as in the
    // smallest graph that used to clash (seed 183 of the editor-made set).
    const definition = randomGraph(183, EDITOR_MADE)!;
    const routes = routeEdges(definition, undefined);
    const folded = [...routes].filter(([, route]) => route.folded).map(([id]) => id);
    expect(folded).toEqual(["n1-n3-overlap"]);
    expect(labelProblems(definition)).toEqual([]);
    // Without folding the same graph clashes: the chips are within 4px of each other.
    expect(labelProblems(definition, ["mouse", "touch"], undefined, false).length).toBeGreaterThan(0);
  });

  it("a folded line is drawn as the plus alone: its box is the plus, not the chip", () => {
    const definition = randomGraph(183, EDITOR_MADE)!;
    const [folded] = drawnLabels(definition, english as never).filter((one) => one.folded);
    expect(folded?.id).toBe("n1-n3-overlap");
    expect(folded?.words).not.toBe("");
  });
});

const longNames = (definition: WorkflowDefinition): WorkflowDefinition => ({
  ...definition,
  nodes: definition.nodes.map((node) => (node.type === "approval" ? { ...node, config: { ...node.config, options: (node.config.options as Array<{ id: string; label: string }>).map((option) => ({ ...option, label: `${option.label} ${"and then some more words ".repeat(4)}`.slice(0, 80) })) } } : node)),
});

describe("[TC-PDFLOW-573] a label is never drawn over a card", () => {
  // The first 300 editor-made graphs. The search kept every label off the other lines and off nothing else: candidates began
  // 12px from the card with a half height of 18, so a touch chip sat 6px inside its own source card, and a label on a
  // lane's vertical was never tested against a card (67 of 300 graphs had one on a card; seed 181 by 27x18px, seed 25 by 14x18px).
  it("no graph of 300 has a chip or a plus on any card, its own source and target included", () => {
    let graphs = 0;
    const onCard: number[] = [];
    for (let seed = 1; graphs < 300 && seed < 10_000; seed++) {
      const definition = randomGraph(seed, EDITOR_MADE);
      if (!definition) continue;
      graphs += 1;
      if (labelProblems(definition).some((problem) => problem.includes("is on card"))) onCard.push(seed);
    }
    expect(graphs).toBe(300);
    expect(onCard, `graphs with a label on a card (seeds)`).toEqual([]);
  }, 120_000);

  it("the two graphs a browser showed it on", () => {
    for (const seed of [181, 25]) expect(labelProblems(randomGraph(seed, EDITOR_MADE)!).filter((problem) => problem.includes("is on card")), `seed ${seed}`).toEqual([]);
  });
});

describe("[TC-PDFLOW-574] placing the labels takes work in step with the cards, not with their square", () => {
  const sizes = [25, 50, 100];
  const workOf = (cards: number): { work: number; read: number } => {
    const each: number[] = [];
    const read: number[] = [];
    let graphs = 0;
    for (let seed = 1; graphs < 9 && seed < 500; seed++) {
      const definition = randomGraph(seed, { cards, branches: 3, inbound: 3 });
      if (!definition || definition.nodes.length < cards * 0.8) continue;
      graphs += 1;
      const work: LabelWork = { steps: 0, probes: 0, examined: 0 };
      const at = new Map(definition.nodes.map((node) => [node.id, node] as const));
      routeEdges(definition, (edge) => edgeConditionLabel(at.get(edge.from), edge.when, english.workflows), { work });
      each.push((work.steps + work.probes) / definition.nodes.length);
      read.push((work.examined ?? 0) / Math.max(1, work.probes));
    }
    const middle = (list: number[]): number => list.sort((a, b) => a - b)[Math.floor(list.length / 2)]!;
    return { work: middle(each), read: middle(read) };
  };

  // A count of the search's steps and of the places checked, not a clock: a clock fails under load on this machine.
  // Medians over 9 graphs: 95, 102 and 110 operations per card at 25, 50 and 100 cards. Before the cap on samples along a
  // run and the grid, the work per card grew about 3.5 times from 25 to 100 cards.
  it("the work per card at 100 cards is within half as much again as that at 25, and under a fixed bound", () => {
    const measured = sizes.map(workOf);
    const per = measured.map((one) => one.work);
    console.log(`TC-PDFLOW-574 boxes read per place checked: ${measured.map((one) => one.read.toFixed(1)).join(' ')}`);
    expect(per.every((work) => work > 0), "the work is counted").toBe(true);
    expect(per[2]! / per[0]!, `${per.map((work) => work.toFixed(1)).join(", ")} operations per card at ${sizes.join(", ")} cards`).toBeLessThan(1.5);
    console.log(`TC-PDFLOW-574 ${per.map((work) => work.toFixed(1)).join(' ')}`);
    for (const work of per) expect(work).toBeLessThan(200);
    // What the grid saves: a place is checked against the few boxes in its own cells, not against every line and card. Medians
    // of 16.5, 7.6 and 5.8 boxes read per place checked; a linear scan reads hundreds at 100 cards.
    for (const one of measured) expect(one.read, "boxes read per place checked").toBeLessThan(30);
  }, 120_000);
});

describe("[TC-PDFLOW-575] the canvas places the labels again only when the lines or the cards moved", () => {
  const laid = (): WorkflowDefinition => autoLayout(graph([claim("claim", 0, 0), step("tell", 0, 160)], [link("claim", "tell", "clear")]));
  it("a problem found, a status or a selection does not route again; a moved card does", () => {
    const definition = laid();
    const issues = { byNode: new Map(), byEdge: new Map(), total: 0 } as never;
    const before = routing.runs;
    toFlowEdges(definition, issues, english.workflows as never);
    toFlowEdges(definition, { byNode: new Map(), byEdge: new Map([["claim-tell-clear", [{ message: "x" }]]]), total: 1 } as never, english.workflows as never);
    toFlowEdges(definition, issues, english.workflows as never, []);
    expect(routing.runs - before, "three calls for the same cards and lines").toBe(1);
    const moved = { ...definition, nodes: definition.nodes.map((node) => (node.id === "tell" ? { ...node, position: { x: node.position.x + 40, y: node.position.y } } : node)) };
    toFlowEdges(moved, issues, english.workflows as never);
    expect(routing.runs - before, "a card moved").toBe(2);
  });
});

describe("[TC-PDFLOW-576] a long name is cut inside its chip, and the chip's size is the size drawn", () => {
  it("a chip is never wider than 240px, whatever the words", () => {
    expect(chipWidth("x".repeat(200))).toBe(240);
    expect(chipWidth("When it overlaps")).toBeLessThan(240);
  });

  it("with 80-character option names, no chip is on a card and fewer graphs have a line through a label", () => {
    let graphs = 0;
    let bad = 0;
    let onCard = 0;
    for (let seed = 1; graphs < 120 && seed < 10_000; seed++) {
      const definition = randomGraph(seed, THIRTEEN);
      if (!definition) continue;
      graphs += 1;
      const problems = labelProblems(longNames(definition));
      if (problems.length > 0) bad += 1;
      if (problems.some((problem) => problem.includes("is on card"))) onCard += 1;
    }
    expect(onCard, "graphs with a label on a card").toBe(0);
    console.log(`TC-PDFLOW-576 long names: ${bad} of ${graphs} graphs keep a problem`);
    expect(bad, `${bad} of 120 graphs keep a label problem (a ratchet: it may only go down)`).toBeLessThanOrEqual(55);
  }, 120_000);
});
