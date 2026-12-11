import { parseWorkflow, WORKFLOW_SCHEMA, WORKFLOW_TRIGGER_EVENTS, type WorkflowDefinition } from "@pdmux/core";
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
import { configWith, nodeFields, nodeSummary, paletteGroup, programChoices, sessionChoices, withField } from "../src/lib/workflows/node-form";
import { NODE_ICONS } from "../src/lib/workflows/node-icons";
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

describe("[TC-PDFLOW-029] the event start in the editor", () => {
  it("an event start is a workflow the server accepts, and says what it waits for", () => {
    const definition = changeTrigger(base(), "start", "trigger.event");
    const start = definition.nodes.find((node) => node.id === "start")!;
    expect(start.config).toEqual({ event: "session.waiting" });
    expect(parseWorkflow(definition).ok).toBe(true);
    const node = { ...start, config: { event: "session.waiting", program: "claude", minSeverity: "warning" } };
    const ko = korean.workflows;
    expect(nodeSummary(node, ko, "ko")).toBe([ko.eventSummary["session.waiting"], "claude", ko.values.minSeverity.warning].join(" · "));
    expect(nodeSummary({ ...node, config: { event: "host.offline" } }, english.workflows, "en")).toBe("When a host goes offline");
  });

  it("the program filter shows only for events about a program, and goes when the event changes", () => {
    const names = (config: Record<string, unknown>): string[] => nodeFields("trigger.event", config).map((spec) => spec.name);
    expect(names({ event: "session.waiting" })).toEqual(["event", "program", "minSeverity"]);
    expect(names({ event: "host.offline" })).toEqual(["event", "minSeverity"]);
    expect(nodeFields("trigger.event", { event: "usage.threshold" }).find((spec) => spec.name === "program")?.widget).toBe("program");
    // A hidden program the parser would refuse is a problem nobody could see.
    expect(configWith("trigger.event", { event: "session.waiting", program: "claude" }, "event", "host.offline")).toEqual({ event: "host.offline" });
    expect(configWith("trigger.event", { event: "session.waiting", program: "claude" }, "event", "session.restarted")).toEqual({ event: "session.restarted", program: "claude" });
  });

  it("every event has words in both languages", () => {
    for (const catalog of [english, korean]) {
      for (const event of WORKFLOW_TRIGGER_EVENTS) {
        expect((catalog.workflows.values.event as Record<string, string>)[event], event).toBeTruthy();
        expect((catalog.workflows.eventSummary as Record<string, string>)[event], event).toBeTruthy();
      }
      expect(catalog.workflows.issues.EVENT_PROGRAM_UNSUPPORTED).toBeTruthy();
      expect(catalog.workflows.runs.byTrigger.event).toBeTruthy();
    }
  });
});

describe("[TC-PDFLOW-030] the HTTP request in the editor", () => {
  it("the form picks a connection, a method, a path and a JSON body", () => {
    const widgets = Object.fromEntries(nodeFields("http.request").map((spec) => [spec.name, spec.widget]));
    expect(widgets).toMatchObject({ connection: "connection", method: "select", path: "text", body: "json" });
    const definition = addNode(base(), "http.request", { position: at, after: "release" }).definition;
    const node = definition.nodes.at(-1)!;
    expect(node.config).toEqual({ method: "GET" });
    // Connection and path are required and have no obvious first answer.
    const parsed = parseWorkflow(definition);
    expect(parsed.ok ? [] : parsed.issues.filter((issue) => issue.nodeId === node.id).map((issue) => issueField(issue)).sort()).toEqual(["connection", "path"]);
    expect(nodeSummary({ ...node, config: { method: "POST", connection: "tracker", path: "/issues" } }, english.workflows, "en")).toBe("POST tracker/issues");
  });

  it("every connection problem has words in both languages", () => {
    const codes = ["CONNECTION_NAME_INVALID", "CONNECTION_URL_INVALID", "CONNECTION_URL_INSECURE", "CONNECTION_METHODS_INVALID", "CONNECTION_HEADERS_INVALID", "CONNECTION_HEADER_RESERVED", "CONNECTION_HEADER_VALUE_REQUIRED", "CONNECTION_NAME_TAKEN", "CONNECTION_NAME_IMMUTABLE", "CONNECTION_LIMIT"];
    for (const catalog of [english, korean]) {
      for (const code of codes) expect((catalog.httpConnections.errors as Record<string, string>)[code], code).toBeTruthy();
      expect(catalog.workflows.issues.HTTP_BODY_NOT_ALLOWED).toBeTruthy();
      expect(catalog.workflows.runView.waitingFor.http).toBeTruthy();
    }
  });
});

describe("[TC-PDFLOW-037] the issue steps in the editor", () => {
  it("both steps pick a tracker connection, take labels as a list and sit in their own palette group", () => {
    const find = Object.fromEntries(nodeFields("issue.find").map((spec) => [spec.name, spec.widget]));
    expect(find).toMatchObject({ connection: "connection", project: "text", labels: "tags", order: "select" });
    const update = Object.fromEntries(nodeFields("issue.update").map((spec) => [spec.name, spec.widget]));
    expect(update).toMatchObject({ connection: "connection", addLabels: "tags", removeLabels: "tags", comment: "textarea" });
    for (const type of ["issue.find", "issue.update"]) {
      expect(paletteGroup(type)).toBe("issues");
      expect(NODE_ICONS[type]).toBeDefined();
    }
  });

  it("a card says which tracker and labels, and an update with nothing to do is a problem", () => {
    const definition = addNode(base(), "issue.update", { position: at, after: "release" }).definition;
    const node = definition.nodes.at(-1)!;
    const parsed = parseWorkflow({ ...definition, nodes: definition.nodes.map((entry) => (entry.id === node.id ? { ...entry, config: { connection: "github", issue: "o/r#1" } } : entry)) });
    expect(parsed.ok ? [] : parsed.issues.map((issue) => issue.code)).toContain("ISSUE_UPDATE_EMPTY");
    expect(nodeSummary({ ...node, config: { connection: "github", issue: "o/r#1", addLabels: ["done"], removeLabels: ["working"], status: "closed" } }, english.workflows, "en")).toBe("+done −working → closed");
    expect(nodeSummary({ ...node, type: "issue.find", config: { connection: "jira", project: "OPS", labels: ["auto"] } }, english.workflows, "en")).toBe("jira · OPS · auto");
  });

  it("every new word exists in both languages", () => {
    for (const catalog of [english, korean]) {
      const words = catalog.workflows;
      for (const type of ["issue.find", "issue.update"]) expect((words.nodeTypes as Record<string, { label: string }>)[type]?.label, type).toBeTruthy();
      for (const field of ["project", "labels", "author", "jql", "order", "issue", "addLabels", "removeLabels", "status", "comment"]) expect((words.fields as Record<string, string>)[field], field).toBeTruthy();
      for (const code of ["ISSUE_UPDATE_EMPTY", "ISSUE_LABEL_CONFLICT", "ISSUE_QUERY_ORDER"]) expect((words.issues as Record<string, string>)[code], code).toBeTruthy();
      expect(words.conditions.found && words.conditions.none).toBeTruthy();
      expect(words.editor.groups.issues).toBeTruthy();
      const connections = catalog.httpConnections;
      for (const code of ["CONNECTION_KIND_INVALID", "CONNECTION_METHODS_TRACKER", "CONNECTION_DEPLOYMENT_REQUIRED", "CONNECTION_SITE_URL_INVALID", "CONNECTION_SETTING_UNUSED"]) expect((connections.errors as Record<string, string>)[code], code).toBeTruthy();
      expect([connections.kinds.github, connections.kinds.jira, connections.deployments.cloud, connections.deployments.datacenter].every(Boolean)).toBe(true);
    }
  });
});

describe("[TC-PDFLOW-038] the issue queue templates", () => {
  for (const id of ["githubIssues", "jiraIssues"] as const) {
    it(`${id}: one issue at a time, claimed before the question and given back on skip`, () => {
      const definition = workflowTemplate(id, english.workflows.templates);
      expect(definition.concurrency).toEqual({ maxRuns: 1 });
      const next = (from: string, when: string): string | undefined => definition.edges.find((edge) => edge.from === from && edge.when === when)?.to;
      expect(next("find", "found")).toBe("claim");
      // No issue, nothing claimed: the run ends at the find.
      expect(next("find", "none")).toBeUndefined();
      expect(next("claim", "success")).toBe("gate");
      expect(next("gate", "skip")).toBe("unclaim");
      const config = (nodeId: string): Record<string, unknown> => definition.nodes.find((node) => node.id === nodeId)!.config;
      // Skip puts back exactly what the claim moved.
      expect(config("unclaim").addLabels).toEqual(config("claim").removeLabels);
      expect(config("unclaim").removeLabels).toEqual(config("claim").addLabels);
      // Both endings let go of the working label and leave a word on the issue.
      for (const end of ["finish", "hold"]) {
        expect(config(end).removeLabels).toEqual(["pdmux-working"]);
        expect(config(end).comment).toBeTruthy();
        expect(next(end, "success")).toBe("release");
      }
      const connections = new Set(definition.nodes.filter((node) => node.type.startsWith("issue.")).map((node) => node.config.connection));
      expect([...connections]).toEqual([id === "githubIssues" ? "github" : "jira"]);
    });
  }
});
