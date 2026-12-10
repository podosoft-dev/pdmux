import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import {
  addNode,
  autoLayout,
  changeTrigger,
  connect,
  indexIssues,
  insertBetween,
  issueField,
  NODE_HEIGHT,
  nextCondition,
  removeNodes,
  setEdgeCondition,
} from "../src/lib/workflows/graph";
import { nodeFields, programChoices, sessionChoices, withField } from "../src/lib/workflows/node-form";
import { WORKFLOW_TEMPLATE_IDS, workflowTemplate } from "../src/lib/workflows/templates";
import { storedScheduleConfig } from "../src/lib/workflows/time";

const at = { x: 0, y: 0 };

function base(): WorkflowDefinition {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "t",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 120 } },
      { id: "release", type: "lease.release", config: {}, position: { x: 0, y: 240 } },
    ],
    edges: [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "release", when: "success" },
    ],
  };
}

describe("[TC-PDFLOW-013] every template is a workflow the server accepts", () => {
  for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      it(`${locale}: ${id} parses with no issues and is laid out`, () => {
        const definition = workflowTemplate(id, catalog.workflows.templates);
        const parsed = parseWorkflow(definition);
        expect(parsed.ok ? [] : parsed.issues).toEqual([]);
        // Laid out: no two cards share a place.
        const places = new Set(definition.nodes.map((node) => `${node.position.x},${node.position.y}`));
        expect(places.size).toBe(definition.nodes.length);
      });
    }
  }
});

describe("[TC-PDFLOW-014] canvas operations", () => {
  it("inserting on an edge keeps its condition on the first half and moves what follows down", () => {
    const start = setEdgeCondition(base(), "e2", "failure");
    const inserted = insertBetween(start, "e2", "notify");
    expect(inserted).not.toBeNull();
    const { definition, id } = inserted!;
    expect(id).toBe("notify");
    expect(definition.edges).toEqual(expect.arrayContaining([
      { id: "e2", from: "pick", to: "notify", when: "failure" },
      expect.objectContaining({ from: "notify", to: "release", when: "success" }),
    ]));
    expect(definition.edges.some((edge) => edge.from === "pick" && edge.to === "release")).toBe(false);
    const release = definition.nodes.find((node) => node.id === "release")!;
    const notify = definition.nodes.find((node) => node.id === "notify")!;
    expect(notify.position).toEqual({ x: 0, y: 240 });
    expect(release.position.y).toBeGreaterThan(240 + NODE_HEIGHT);
  });

  it("a trigger cannot be inserted on an edge", () => {
    expect(insertBetween(base(), "e1", "trigger.webhook")).toBeNull();
  });

  it("a new edge takes the next unused branch, then success", () => {
    let definition = addNode(base(), "condition", { position: at, after: "pick" }).definition;
    const condition = definition.nodes.find((node) => node.id === "condition")!;
    definition = connect(definition, "condition", "release");
    expect(definition.edges.at(-1)).toMatchObject({ from: "condition", to: "release", when: "true" });
    expect(nextCondition(definition, condition)).toBe("false");
    // The same edge twice is not added.
    expect(connect(definition, "condition", "release", "true").edges.length).toBe(definition.edges.length);
  });

  it("removing a node takes its edges; what it leaves behind is an orphan the parser names", () => {
    const definition = removeNodes(base(), ["pick"]);
    expect(definition.edges).toEqual([]);
    const parsed = parseWorkflow(definition);
    expect(parsed.ok ? [] : indexIssues(parsed.issues).byNode.get("release")?.map((issue) => issue.code)).toEqual(["ORPHAN", "SESSION_REF_REQUIRED"]);
  });

  it("issues are filed on the node and field they name", () => {
    const { definition, id } = addNode(base(), "agent.start", { position: at, after: "pick" });
    expect(id).toBe("start2");
    const parsed = parseWorkflow(definition);
    expect(parsed.ok).toBe(false);
    const issues = parsed.ok ? [] : (indexIssues(parsed.issues).byNode.get(id) ?? []);
    expect(issues.map((issue) => [issue.code, issueField(issue)])).toContainEqual(["FIELD_REQUIRED", "program"]);
    expect(issueField({ path: "nodes[2].config.options[1].id" })).toBe("options");
    expect(issueField({ path: "nodes[2].retry" })).toBe("retry");
    expect(issueField({ path: "name" })).toBeNull();
  });

  it("changing the trigger keeps its id, place and edges", () => {
    const definition = changeTrigger(base(), "start", "trigger.schedule");
    // A new schedule is weekday mornings where the person is, stored as the editor stores every schedule.
    expect(definition.nodes[0]).toEqual({ id: "start", type: "trigger.schedule", config: storedScheduleConfig({ kind: "weekdays", hour: 9, minute: 0 }), position: at });
    expect(definition.edges).toEqual(base().edges);
  });

  it("tidy-up lays nodes out top to bottom in edge order", () => {
    const definition = autoLayout(base());
    const y = (id: string): number => definition.nodes.find((node) => node.id === id)!.position.y;
    expect(y("start")).toBeLessThan(y("pick"));
    expect(y("pick")).toBeLessThan(y("release"));
  });
});

describe("[TC-PDFLOW-014] the settings form reads the node spec", () => {
  it("agent.start offers program, model and effort controls from its spec", () => {
    const widgets = Object.fromEntries(nodeFields("agent.start").map((spec) => [spec.name, spec.widget]));
    expect(widgets).toMatchObject({ session: "session", program: "program", model: "model", effort: "effort", permissionMode: "permission" });
    expect(nodeFields("agent.prompt").find((spec) => spec.name === "text")?.widget).toBe("textarea");
  });

  it("programs come from hosts in scope; none reported means every known one, flagged", () => {
    const definition = addNode(base(), "agent.start", { position: at, after: "pick" }).definition;
    const node = definition.nodes.at(-1)!;
    const hosts = [
      { id: "a", label: "a", tags: ["lab"], aiPrograms: { programs: [{ id: "codex" }] } },
      { id: "b", label: "b", tags: ["office"], aiPrograms: { programs: [{ id: "claude" }, { id: "opencode" }] } },
      { id: "c", label: "c", tags: ["lab"], aiPrograms: null },
    ];
    expect(programChoices(hosts, definition, node)).toEqual({ programs: ["claude", "codex", "opencode"], unknown: false });
    const lab = { ...definition, hostScope: { tags: ["lab"] } };
    expect(programChoices(hosts, lab, node)).toEqual({ programs: ["codex"], unknown: false });
    const nobody = { ...definition, hostScope: { hostIds: ["c"] } };
    expect(programChoices(hosts, nobody, node).unknown).toBe(true);
    // The pick's own narrowing counts too.
    const picked = { ...definition, nodes: definition.nodes.map((candidate) => (candidate.id === "pick" ? { ...candidate, config: { want: "shell", tags: ["office"] } } : candidate)) };
    expect(programChoices(hosts, picked, node).programs).toEqual(["claude", "opencode"]);
  });

  it("a session field offers only picks that run before the node", () => {
    const definition = addNode(base(), "agent.wait", { position: at, after: "release" }).definition;
    expect(sessionChoices(definition, definition.nodes.at(-1)!)).toEqual(["pick"]);
    expect(sessionChoices(definition, definition.nodes[0]!)).toEqual([]);
  });

  it("clearing a field removes it, so a required one reads as missing", () => {
    expect(withField({ program: "claude", model: "x" }, "model", "")).toEqual({ program: "claude" });
    expect(withField({}, "args", [])).toEqual({});
  });
});
