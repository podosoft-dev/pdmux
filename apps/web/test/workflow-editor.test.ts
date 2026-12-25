import { parseWorkflow, REPEAT_TYPE, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA, WORKFLOW_TRIGGER_EVENTS, type WorkflowDefinition } from "@pdmux/core";
import { DISPATCH_KEYS } from "@pdmux/protocol";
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
  kindsAfter,
  NODE_HEIGHT,
  NODE_TYPE_ORDER,
  nextCondition,
  removeNodes,
  setEdgeCondition,
} from "../src/lib/workflows/graph";
import { answerKeyNames, answerKeysOf, approvalLanguages, choicesOf, choicesText, conditionLabel, configWith, constraintText, edgeConditionLabel, fieldLabel, fieldMessages, grantsOf, issueText, nodeFields, nodeSummary, paletteGroup, permissionHint, programChoices, sessionChoices, translationOf, withField, withTranslation } from "../src/lib/workflows/node-form";
import { boxesOf, COLUMN_GAP, edgePrimacy, FRAME_PAD, mainPath, NODE_WIDTH, ROW_GAP, roundedPath, routeEdges, routePoints, type EdgeRoute } from "../src/lib/workflows/layout";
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

  it("[TC-PDCOORD-079] a clean-up offers claim.check, not claim.set or claim.release, and its session field offers the run's picks", () => {
    const definition: WorkflowDefinition = {
      ...base(),
      nodes: [
        ...base().nodes,
        { id: "clean", type: "cleanup.start", config: {}, position: { x: 300, y: 0 } },
        { id: "look", type: "claim.check", config: { session: "pick" }, position: { x: 300, y: 120 } },
      ],
      edges: [...base().edges, { id: "c1", from: "clean", to: "look", when: "success" }],
    };
    expect(parseWorkflow(definition).ok).toBe(true);
    const offered = kindsAfter(definition, "clean") ?? [];
    expect(offered).toContain("claim.check");
    expect(offered.filter((kind) => kind === "claim.set" || kind === "claim.release")).toEqual([]);
    // No pick runs in a clean-up: the step names one of the run's.
    expect(sessionChoices(definition, definition.nodes.at(-1)!)).toEqual(["pick"]);
  });

  it("clearing a field removes it, so a required one reads as missing", () => {
    expect(withField({ program: "claude", model: "x" }, "model", "")).toEqual({ program: "claude" });
    expect(withField({}, "args", [])).toEqual({});
  });
});

describe("[TC-PDFLOW-057] answering a dialog in the editor", () => {
  it("offers a number, keys as a list, the text and a time limit, in the node's own words", () => {
    const widgets = Object.fromEntries(nodeFields("agent.answer").map((spec) => [spec.name, spec.widget]));
    expect(widgets).toEqual({ session: "session", choice: "choices", keys: "keys", text: "textarea", submit: "switch", timeoutSec: "number" });
    expect(fieldLabel("agent.answer", "text", english.workflows)).toBe("Text to type");
    expect(fieldLabel("agent.prompt", "text", english.workflows)).toBe("Prompt");
    expect(fieldLabel("agent.answer", "choice", korean.workflows)).toBe(korean.workflows.fields.choice);
    expect(fieldLabel("agent.answer", "text", korean.workflows)).toBe(korean.workflows.typeFields["agent.answer"].text);
    expect(korean.workflows.nodeTypes["agent.answer"].label).not.toBe(english.workflows.nodeTypes["agent.answer"].label);
    expect(NODE_ICONS["agent.answer"]).toBeDefined();
  });

  it("says what is wrong with an answer, and what it will press", () => {
    for (const code of ["ANSWER_CHOICE_AND_KEYS", "ANSWER_EMPTY", "ANSWER_CHOICES_TEXT", "ANSWER_TOO_MANY_KEYS"]) {
      expect(issueText({ code }, english.workflows)).not.toBe(english.workflows.issues.other);
      expect(issueText({ code }, korean.workflows)).not.toBe(korean.workflows.issues.other);
    }
    const node = { id: "reply", type: "agent.answer", config: { choice: 2, text: "because\nit is" }, position: at };
    expect(nodeSummary(node, english.workflows, "en")).toBe("#2 · because it is");
    expect(nodeSummary({ ...node, config: { keys: ["escape"] } }, english.workflows, "en")).toBe("escape");
    expect(nodeSummary({ ...node, config: { choice: [1, 3] } }, english.workflows, "en")).toBe("#1, 3");
  });

  it("lists the keys it may press from the protocol, reads them in any case, and names the first it refuses once", () => {
    // The hint is the protocol's list, so a key added there is offered without a second copy.
    const names = answerKeyNames();
    for (const key of DISPATCH_KEYS.filter((name) => !/^\d$/.test(name))) expect(names.split(", "), key).toContain(key);
    expect(names).toContain("0\u20139");
    expect(english.workflows.sheet.keysHint.replace("{keys}", names)).toContain("ctrl-c");
    expect(answerKeyNames(["enter", "1", "2", "y"])).toBe("enter, 1, 2, y");
    // Typed with a capital, as a phone does on its own.
    expect(answerKeysOf(" Down, Enter ,ESCAPE")).toEqual(["down", "enter", "escape"]);

    const typed = answerKeysOf("down, return, Enter, home");
    const node = { id: "reply", type: "agent.answer", config: { keys: typed }, position: at };
    const parsed = parseWorkflow({ ...base(), nodes: [...base().nodes, node] });
    expect(parsed.ok).toBe(false);
    const issues = parsed.ok ? [] : parsed.issues;
    expect(issues.filter((issue) => issue.path.includes(".config.keys[")).length).toBe(2);
    expect(fieldMessages(issues, node, "keys", english.workflows)).toEqual(["\u201creturn\u201d is not a key this step can press."]);
    expect(fieldMessages(issues, node, "keys", korean.workflows)).toEqual([korean.workflows.sheet.keyNotAllowed.replace("{key}", "return")]);
    // Any other field reads as before, each sentence once.
    expect(fieldMessages(issues, node, "text", english.workflows)).toEqual([]);
  });

  it("reads a choice as one number, or one per question", () => {
    expect(choicesOf("2")).toBe(2);
    expect(choicesOf(" 1, 3 ")).toEqual([1, 3]);
    expect(choicesOf("")).toBeUndefined();
    // Kept as typed, so the parser names the field.
    expect(choicesOf("two")).toBe("two");
    expect(choicesText([1, 3])).toBe("1, 3");
    expect(choicesText(2)).toBe("2");
  });
});

describe("[TC-PDFLOW-059] [TC-PDFLOW-060] a wait offers the interrupted and intervened branches", () => {
  it("offers both after waiting, named in each language", () => {
    const definition = addNode(base(), "agent.wait", { position: at, after: "release" }).definition;
    const wait = definition.nodes.at(-1)!;
    const offered: string[] = [];
    let current = definition;
    for (let i = 0; i < 4; i += 1) {
      const when = nextCondition(current, wait);
      offered.push(when);
      current = { ...current, edges: [...current.edges, { id: `x${i}`, from: wait.id, to: "release", when }] };
    }
    expect(offered).toEqual(["idle", "waiting", "interrupted", "intervened"]);
    for (const when of ["interrupted", "intervened"]) {
      expect(conditionLabel(when, english.workflows)).not.toBe(when);
      expect(conditionLabel(when, korean.workflows)).not.toBe(when);
    }
  });

  it("names the four branches of a wait alike: each says when, not what happened", () => {
    const branches = ["idle", "waiting", "interrupted", "intervened"];
    // Korean: every label ends in the conditional ending (U+BA74), as the first two do.
    for (const when of branches) expect(conditionLabel(when, korean.workflows), when).toMatch(/\uBA74$/);
    // English: "When", and a person's typing in the present tense, as "When it asks" is.
    for (const when of branches) expect(conditionLabel(when, english.workflows), when).toMatch(/^When /);
    expect(conditionLabel("intervened", english.workflows)).toBe("When a person types");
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
    const codes = ["CONNECTION_NAME_INVALID", "CONNECTION_URL_INVALID", "CONNECTION_URL_INSECURE", "CONNECTION_METHODS_INVALID", "CONNECTION_HEADERS_INVALID", "CONNECTION_HEADER_RESERVED", "CONNECTION_HEADER_VALUE_REQUIRED", "CONNECTION_CHANGED", "CONNECTION_INTERNAL_ADMIN_ONLY", "CONNECTION_NAME_TAKEN", "CONNECTION_NAME_IMMUTABLE", "CONNECTION_LIMIT"];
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

describe("issue.get and the assignee in the editor", () => {
  it("[TC-PDWEB-161] offers the read node in the issues group of the add menu, with its own icon", () => {
    expect(NODE_TYPE_ORDER).toContain("issue.get");
    expect(paletteGroup("issue.get")).toBe("issues");
    expect(NODE_ICONS["issue.get"]).toBeDefined();
    expect(NODE_ICONS["issue.get"]).not.toBe(NODE_ICONS["issue.find"]);
    expect(NODE_ICONS["issue.get"]).not.toBe(NODE_ICONS["issue.update"]);
  });

  it("[TC-PDWEB-162] its form picks a connection, takes the issue as a template, a count and a switch; update gains a one-line assignee", () => {
    const get = Object.fromEntries(nodeFields("issue.get").map((spec) => [spec.name, spec.widget]));
    expect(get).toEqual({ connection: "connection", issue: "text", comments: "number", attachments: "switch", save: "save" });
    const update = Object.fromEntries(nodeFields("issue.update").map((spec) => [spec.name, spec.widget]));
    expect(update).toMatchObject({ assignee: "text", addLabels: "tags", status: "text", comment: "textarea" });
    // The form keeps the order the server applies the changes in: labels, assignee, status, comment.
    const order = nodeFields("issue.update").map((spec) => spec.name);
    expect(order.indexOf("removeLabels")).toBeLessThan(order.indexOf("assignee"));
    expect(order.indexOf("assignee")).toBeLessThan(order.indexOf("status"));
    expect(order.indexOf("status")).toBeLessThan(order.indexOf("comment"));
  });

  it("[TC-PDWEB-163] a card says which issue is read and who it is assigned to", () => {
    const node = { id: "read", type: "issue.get", config: { connection: "jira", issue: "{{ nodes.find.output.key }}" }, position: at };
    expect(nodeSummary(node, english.workflows, "en")).toBe("jira · {{ nodes.find.output.key }}");
    const update = { id: "up", type: "issue.update", config: { connection: "github", issue: "o/r#1" }, position: at };
    expect(nodeSummary({ ...update, config: { ...update.config, assignee: "octo", status: "closed" } }, english.workflows, "en")).toBe("@octo → closed");
    expect(nodeSummary({ ...update, config: { ...update.config, assignee: "@me", addLabels: ["working"] } }, english.workflows, "en")).toBe("+working @me");
  });

  it("[TC-PDWEB-164] a new read node asks for what it needs, and an update with only an assignee is a whole update", () => {
    const definition = addNode(base(), "issue.get", { position: at, after: "release" }).definition;
    const node = definition.nodes.at(-1)!;
    expect(node.config).toEqual({});
    const parsed = parseWorkflow(definition);
    const fields = parsed.ok ? [] : (indexIssues(parsed.issues).byNode.get(node.id) ?? []).map((issue) => [issue.code, issueField(issue)]);
    expect(fields).toEqual(expect.arrayContaining([["FIELD_REQUIRED", "connection"], ["FIELD_REQUIRED", "issue"]]));
    const only = addNode(base(), "issue.update", { position: at, after: "release" }).definition;
    const withAssignee = { ...only, nodes: only.nodes.map((entry) => (entry.id === only.nodes.at(-1)!.id ? { ...entry, config: { connection: "github", issue: "o/r#1", assignee: "@me" } } : entry)) };
    const result = parseWorkflow(withAssignee);
    expect(result.ok ? [] : result.issues.filter((issue) => issue.code === "ISSUE_UPDATE_EMPTY")).toEqual([]);
  });

  it("[TC-PDWEB-165] every new word exists in English and Korean, and the Korean joins no words with a middle dot", () => {
    for (const catalog of [english, korean]) {
      const words = catalog.workflows;
      expect((words.nodeTypes as Record<string, { label: string; description: string }>)["issue.get"]?.label).toBeTruthy();
      expect((words.nodeTypes as Record<string, { label: string; description: string }>)["issue.get"]?.description).toBeTruthy();
      for (const field of ["assignee", "comments", "attachments"]) {
        expect((words.fields as Record<string, string>)[field], `fields.${field}`).toBeTruthy();
        // How many comments it reads is the field's name; what the number may be is under it.
        const said = field === "comments" ? words.fieldRules : words.fieldHints;
        expect((said as Record<string, string>)[field], field).toBeTruthy();
      }
      expect(words.issues.ISSUE_UPDATE_EMPTY).toBeTruthy();
    }
    expect(korean.workflows.nodeTypes["issue.get"].label).not.toBe(english.workflows.nodeTypes["issue.get"].label);
    expect(korean.workflows.issues.ISSUE_UPDATE_EMPTY).not.toBe(english.workflows.issues.ISSUE_UPDATE_EMPTY);
    const koreanWords = [korean.workflows.nodeTypes["issue.get"].description, korean.workflows.nodeTypes["issue.update"].description, korean.workflows.fields.assignee, korean.workflows.fieldHints.assignee, korean.workflows.fieldRules.comments, korean.workflows.fieldHints.attachments, korean.workflows.issues.ISSUE_UPDATE_EMPTY].join(" ");
    expect(koreanWords).not.toContain("\u00b7");
    // The caps the hint states are the ones the server applies.
    expect(english.workflows.fieldRules.comments).toContain("most is 50");
    expect(english.workflows.fieldRules.comments).toContain("8,000");
  });

  it("[TC-PDWEB-166] a workflow with the read node and an assignee survives export and import unchanged", () => {
    const original = {
      schema: WORKFLOW_SCHEMA,
      name: "Read then assign",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: at },
        { id: "read", type: "issue.get", config: { connection: "github", issue: "o/r#1", comments: 20, attachments: true }, position: at },
        { id: "claim", type: "issue.update", config: { connection: "github", issue: "{{ nodes.read.output.key }}", assignee: "@me" }, position: at },
      ],
      edges: [{ id: "e0", from: "start", to: "read", when: "success" }, { id: "e1", from: "read", to: "claim", when: "success" }],
    };
    const imported = parseWorkflow(JSON.parse(JSON.stringify(original)) as unknown);
    expect(imported.ok).toBe(true);
    expect(imported.ok ? imported.definition : null).toMatchObject({ nodes: original.nodes });
  });
});

describe("[TC-PDFLOW-038] the issue queue templates", () => {
  for (const id of ["githubIssues", "jiraIssues"] as const) {
    it(`${id}: one issue at a time, claimed before the question and given back on skip, by the labels the person wrote`, () => {
      const project = id === "githubIssues" ? "octo/app" : "OPS";
      const progress = { started: "started", done: "finished", blocked: "stuck" };
      const definition = workflowTemplate(id, english.workflows.templates, "en", { connection: "tracker", project, label: "queue", progress });
      expect(definition.concurrency).toEqual({ maxRuns: 1 });
      const next = (from: string, when: string): string | undefined => definition.edges.find((edge) => edge.from === from && edge.when === when)?.to;
      expect(next("find", "found")).toBe("claim");
      // No issue, nothing claimed: the run ends at the find.
      expect(next("find", "none")).toBeUndefined();
      expect(next("claim", "success")).toBe("gate");
      expect(next("gate", "skip")).toBe("unclaim");
      const config = (nodeId: string): Record<string, unknown> => definition.nodes.find((node) => node.id === nodeId)?.config ?? {};
      // The label issues are picked by is only read: the claim adds the started label and takes nothing off.
      expect(config("find").labels).toEqual(["queue"]);
      expect(config("claim")).toMatchObject({ addLabels: ["started"] });
      expect(config("claim").removeLabels).toBeUndefined();
      // Skip takes off exactly what the claim added.
      expect(config("unclaim").removeLabels).toEqual(config("claim").addLabels);
      expect(config("unclaim").addLabels).toBeUndefined();
      // Both endings let go of the started label, add their own and leave a word on the issue.
      expect([config("finish").addLabels, config("hold").addLabels]).toEqual([["finished"], ["stuck"]]);
      for (const end of ["finish", "hold"]) {
        expect(config(end).removeLabels).toEqual(["started"]);
        expect(config(end).comment).toBeTruthy();
        expect(next(end, "success")).toBe("release");
      }
      const connections = new Set(definition.nodes.filter((node) => node.type.startsWith("issue.")).map((node) => node.config.connection));
      expect([...connections]).toEqual(["tracker"]);
    });
  }
});

describe("[TC-PDFLOW-039] the tidy-up stands the main path in one column and branches to its right", () => {
  const pitch = { x: NODE_WIDTH + COLUMN_GAP, y: NODE_HEIGHT + ROW_GAP };
  const flow = (nodes: Array<[string, string, Record<string, unknown>?]>, links: Array<[string, string, string?]>): WorkflowDefinition => ({
    schema: WORKFLOW_SCHEMA,
    name: "t",
    inputs: [],
    nodes: nodes.map(([id, type, config]) => ({ id, type, config: config ?? {}, position: at })),
    edges: links.map(([from, to, when], index) => ({ id: `e${index + 1}`, from, to, when: when ?? "success" })),
  });
  // The issue workflow a person found unreadable: a gate, a detour while the AI asks, eight ways into "blocked".
  const issues = (): WorkflowDefinition => flow(
    [
      ["trigger", "trigger.schedule", { cron: "*/30 * * * *" }], ["find", "issue.find"], ["claim", "issue.update"],
      ["gate", "approval", { options: [{ id: "start", label: "Start" }, { id: "skip", label: "Skip" }] }], ["skip", "issue.update"],
      ["pick", "session.pick"], ["prep", "host.exec"], ["start", "agent.start"], ["prompt", "agent.prompt"], ["wait", "agent.wait"],
      ["asked", "approval", { options: [{ id: "continue", label: "Continue" }, { id: "stop", label: "Stop" }] }], ["ask_screen", "session.screen"],
      ["verify", "host.exec"], ["screen", "session.screen"], ["review", "approval", { options: [{ id: "push", label: "Push" }, { id: "discard", label: "Discard" }] }],
      ["push", "host.exec"], ["done", "issue.update"], ["blocked", "issue.update"], ["checkfail", "issue.update"], ["quit", "agent.prompt"], ["release", "lease.release"],
    ],
    [
      ["trigger", "find"], ["find", "claim", "found"], ["claim", "gate"], ["gate", "skip", "skip"], ["gate", "pick", "start"], ["pick", "prep"], ["prep", "start"],
      ["start", "prompt"], ["prompt", "wait"], ["wait", "verify", "idle"], ["wait", "asked", "waiting"], ["wait", "ask_screen", "waiting"], ["asked", "verify", "continue"],
      ["verify", "screen"], ["verify", "checkfail", "failure"], ["screen", "review"], ["review", "push", "push"], ["push", "done"], ["review", "blocked", "discard"],
      ["asked", "blocked", "stop"], ["push", "blocked", "failure"], ["wait", "blocked", "failure"], ["prep", "blocked", "failure"], ["start", "blocked", "failure"],
      ["prompt", "blocked", "failure"], ["screen", "blocked", "failure"], ["done", "quit"], ["blocked", "quit"], ["checkfail", "quit"], ["quit", "release"],
    ],
  );
  const placed = (definition: WorkflowDefinition): Map<string, { x: number; y: number }> => new Map(definition.nodes.map((node) => [node.id, node.position] as const));
  /**
   * Every route's segments that pass through a card other than the edge's own two, measured on the
   * boxes the canvas draws: a repeat group is its frame. A line outside a frame goes around the frame,
   * not the cards in it, and a line inside goes around its frame's cards only; "again" is a mark on
   * its step, never a line (WORKFLOWS.md §5.5).
   */
  const crossings = (definition: WorkflowDefinition): string[] => {
    const routes = routeEdges(definition);
    const boxes = boxesOf(definition);
    const groupOf = new Map(definition.nodes.map((node) => [node.id, node.group] as const));
    const found: string[] = [];
    for (const edge of definition.edges) {
      if (groupOf.get(edge.from) === edge.to) continue;
      const route = routes.get(edge.id);
      const from = boxes.get(edge.from)!;
      const to = boxes.get(edge.to)!;
      if (!route) {
        found.push(`${edge.from}->${edge.to} has no route`);
        continue;
      }
      const points = routePoints(route, { x: from.x + from.width / 2, y: from.y + from.height }, { x: to.x + to.width / 2, y: to.y });
      for (const [id, card] of boxes) {
        if (id === edge.from || id === edge.to || groupOf.get(id) !== groupOf.get(edge.from)) continue;
        const hit = points.some((point, i) => i > 0
          && Math.min(point.x, points[i - 1]!.x) < card.x + card.width && Math.max(point.x, points[i - 1]!.x) > card.x
          && Math.min(point.y, points[i - 1]!.y) < card.y + card.height && Math.max(point.y, points[i - 1]!.y) > card.y);
        if (hit) found.push(`${edge.from}->${edge.to} through ${id}`);
      }
    }
    return found;
  };

  it("finds the main path by success, the first branch and the longest way", () => {
    expect(mainPath(issues())).toEqual(["trigger", "find", "claim", "gate", "pick", "prep", "start", "prompt", "wait", "verify", "screen", "review", "push", "done", "quit", "release"]);
    expect(edgePrimacy({ when: "failure" }, undefined)).toBe(0);
    expect(edgePrimacy({ when: "found" }, { id: "f", type: "issue.find", config: {}, position: at })).toBeGreaterThan(edgePrimacy({ when: "none" }, { id: "f", type: "issue.find", config: {}, position: at }));
  });

  it("stands the main path in column 0, one row after another, and every other card to its right", () => {
    const definition = autoLayout(issues());
    const at = placed(definition);
    const main = mainPath(definition);
    for (const [index, id] of main.entries()) {
      expect(at.get(id)!.x, id).toBe(0);
      if (index > 0) expect(at.get(id)!.y, id).toBeGreaterThan(at.get(main[index - 1]!)!.y);
    }
    for (const id of ["skip", "asked", "ask_screen", "checkfail", "blocked"]) expect(at.get(id)!.x, id).toBeGreaterThan(0);
    // The card eight branches end in is next to the main path; its lane is its own.
    expect(at.get("blocked")!.x).toBe(pitch.x);
    // The detour while the AI asks sits beside the row the main path leaves free for it.
    expect(at.get("asked")!.y).toBe(at.get("wait")!.y + pitch.y);
    expect(at.get("verify")!.y).toBe(at.get("wait")!.y + 2 * pitch.y);
    expect(crossings(definition)).toEqual([]);
  });

  it("runs every line at right angles, turning only in the gaps, and goes around a card in the way", () => {
    const definition = autoLayout(issues());
    const routes = routeEdges(definition);
    const route = (from: string, to: string): EdgeRoute | undefined => routes.get(definition.edges.find((edge) => edge.from === from && edge.to === to)!.id);
    expect(route("prep", "start")).toMatchObject({ kind: "straight" });
    // A branch steps out in the gap below its card.
    const out = route("gate", "skip");
    expect(out).toMatchObject({ kind: "step" });
    const gate = placed(definition).get("gate")!;
    // (Not in the middle of the gap: the lowest piece is the straight branch's, for its label.)
    const turn = out?.kind === "step" ? out.y : 0;
    expect(turn).toBeGreaterThan(gate.y + NODE_HEIGHT);
    expect(turn).toBeLessThan(gate.y + NODE_HEIGHT + ROW_GAP / 2);
    // A card a person dragged into the lane of "blocked" is gone around, on the right.
    const moved = { ...definition, nodes: definition.nodes.map((node) => (node.id === "ask_screen" ? { ...node, position: { x: pitch.x, y: placed(definition).get("review")!.y } } : node)) };
    expect(crossings(moved)).toEqual([]);
    expect(route("prep", "blocked")).toMatchObject({ kind: "step" });
    const around = routeEdges(moved).get(moved.edges.find((edge) => edge.from === "prep" && edge.to === "blocked")!.id);
    expect(around).toMatchObject({ kind: "detour" });
  });

  it("lays out a draft with a cycle or a card connected to nothing", () => {
    const cyclic = autoLayout(flow([["start", "trigger.manual"], ["a", "host.exec"], ["b", "host.exec"], ["lone", "notify"]], [["start", "a"], ["a", "b"], ["b", "a"]]));
    const at = placed(cyclic);
    expect(at.get("a")!.y).toBeLessThan(at.get("b")!.y);
    expect(new Set(cyclic.nodes.map((node) => `${node.position.x},${node.position.y}`)).size).toBe(4);
  });

  it("places every template's main path in one column with no line through a card", () => {
    for (const templateId of WORKFLOW_TEMPLATE_IDS) {
      const definition = workflowTemplate(templateId, english.workflows.templates);
      const main = mainPath(definition);
      // A repeat group on the path is a frame around cards in that column: it starts its padding to the left.
      const frames = new Set(definition.nodes.filter((node) => node.type === REPEAT_TYPE).map((node) => node.id));
      for (const id of main) expect(placed(definition).get(id)!.x, `${templateId}: ${id}`).toBe(frames.has(id) ? -FRAME_PAD : 0);
      for (const node of definition.nodes) {
        if (!node.group || !main.includes(node.group)) continue;
        // A hand-over inside a group is a branch: it stands to the right of the group's column.
        if (node.type === "handoff") expect(node.position.x, `${templateId}: ${node.id}`).toBeGreaterThan(0);
        else expect(node.position.x, `${templateId}: ${node.id}`).toBe(0);
      }
      expect(crossings(definition), templateId).toEqual([]);
    }
  });
});

describe("[TC-PDFLOW-039] a branch's label names the line that turns there", () => {
  it("sits just before its own turn, so two branches on one run each label their own", () => {
    const from = { x: 0, y: 0 };
    const near = roundedPath(routePoints({ kind: "step", y: 32 }, from, { x: 288, y: 128 }));
    const far = roundedPath(routePoints({ kind: "step", y: 32 }, from, { x: 864, y: 128 }));
    expect(near.label).toEqual({ x: 288 - 72, y: 32 });
    expect(far.label).toEqual({ x: 864 - 72, y: 32 });
    // Going left, before the turn on the left.
    expect(roundedPath(routePoints({ kind: "step", y: 32 }, { x: 576, y: 0 }, { x: 0, y: 128 })).label).toEqual({ x: 72, y: 32 });
    // A short run: its middle. A straight line: its middle.
    expect(roundedPath(routePoints({ kind: "step", y: 32 }, from, { x: 100, y: 128 })).label).toEqual({ x: 50, y: 32 });
    expect(roundedPath(routePoints({ kind: "straight" }, from, { x: 0, y: 128 })).label).toEqual({ x: 0, y: 64 });
  });

  it("puts a straight branch's label below the turns of its own card's other branches", () => {
    const card = (id: string, x: number, row: number) => ({ id, type: "claim.check", config: {}, position: { x, y: row * (NODE_HEIGHT + ROW_GAP) } });
    const graph = (nodes: ReturnType<typeof card>[], edges: Array<[string, string, string]>) =>
      ({ schema: WORKFLOW_SCHEMA, name: "x", nodes, edges: edges.map(([from, to, when], index) => ({ id: `e${index}`, from, to, when })) }) as unknown as WorkflowDefinition;
    const step = NODE_WIDTH + COLUMN_GAP;
    /** The straight route's label is below the sibling's run across, by more than half a chip (12px). */
    const clearOf = (routes: Map<string, EdgeRoute>, straight: string, sibling: string): void => {
      const own = routes.get(straight);
      const other = routes.get(sibling);
      if (own?.kind !== "straight" || own.labelY === undefined || !other || other.kind === "straight") throw new Error(`${straight} is not a straight route with a label place beside a turning ${sibling}`);
      expect(own.labelY - 12).toBeGreaterThan(other.kind === "step" ? other.y : other.y1);
    };
    // A claim's two branches: one straight down, one to the next column.
    const right = routeEdges(graph([card("claim", 0, 0), card("look", 0, 1), card("drop", step, 1)], [["claim", "look", "clear"], ["claim", "drop", "overlap"]]));
    expect(right.get("e1")?.kind).toBe("step");
    clearOf(right, "e0", "e1");
    // The other branch going left.
    const left = routeEdges(graph([card("claim", step, 0), card("look", step, 1), card("drop", 0, 1)], [["claim", "look", "clear"], ["claim", "drop", "overlap"]]));
    clearOf(left, "e0", "e1");
    // Around a card in the way, on the right.
    const around = routeEdges(graph([card("claim", 0, 0), card("look", 0, 1), card("drop", 0, 2)], [["claim", "look", "clear"], ["claim", "drop", "overlap"], ["look", "drop", "success"]]));
    expect(around.get("e1")?.kind).toBe("detour");
    clearOf(around, "e0", "e1");
    // From a card with no other branch: in the middle of its line, unless that is where another line joins (the detour's
    // last run meets this vertical at its y2), where its "+" would read as the detour's: it moves off the join.
    const detour = around.get("e1");
    const plus = around.get("e2");
    if (detour?.kind !== "detour" || plus?.kind !== "straight" || plus.labelY === undefined) throw new Error("the plus of a line beside a joining detour is moved off the join");
    expect(Math.abs(plus.labelY - detour.y2)).toBeGreaterThan(18);
    // Another card's line running across at that height is not a sibling.
    const apart = routeEdges(graph([card("a", 0, 0), card("b", 0, 1), card("c", step, 0), card("d", 2 * step, 1)], [["a", "b", "clear"], ["c", "d", "overlap"]]));
    expect(apart.get("e1")?.kind).toBe("step");
    expect(apart.get("e0")).toEqual({ kind: "straight" });
    expect(routeEdges(graph([card("a", 0, 0), card("b", 0, 1)], [["a", "b", "success"]])).get("e0")).toEqual({ kind: "straight" });
  });
});

describe("[TC-PDFLOW-042] an approval's other languages in the editor", () => {
  const base = { title: "Ship?", options: [{ id: "go", label: "Ship it" }, { id: "stop", label: "Hold" }] };

  it("starts a new approval with answers in the editor's language", () => {
    const empty = { schema: WORKFLOW_SCHEMA, name: "x", nodes: [], edges: [] } as unknown as WorkflowDefinition;
    const words = { approve: korean.workflows.sheet.defaultApprove, reject: korean.workflows.sheet.defaultReject };
    const { definition, id } = addNode(empty, "approval", { position: { x: 0, y: 0 }, words });
    expect(definition.nodes.find((node) => node.id === id)?.config.options).toEqual([{ id: "approve", label: "승인" }, { id: "reject", label: "거부" }]);
  });

  it("writes and clears words per language, so a cleared box falls back instead of saving nothing", () => {
    let config: Record<string, unknown> = base;
    config = withTranslation(config, "ko", { kind: "words", name: "title" }, "내보낼까요?");
    config = withTranslation(config, "ko", { kind: "option", id: "go" }, "내보내기");
    config = withTranslation(config, "ko", { kind: "option", id: "stop" }, "보류");
    expect(config).toEqual({
      title: "Ship?",
      localized: { ko: { title: "내보낼까요?" } },
      options: [{ id: "go", label: "Ship it", labels: { ko: "내보내기" } }, { id: "stop", label: "Hold", labels: { ko: "보류" } }],
    });
    expect(translationOf(config, "ko", { kind: "option", id: "go" })).toBe("내보내기");
    expect(parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "x", nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "ask", type: "approval", config, position: { x: 0, y: 0 } },
    ], edges: [{ id: "e1", from: "start", to: "ask", when: "success" }] }).ok).toBe(true);

    config = withTranslation(config, "ko", { kind: "words", name: "title" }, "");
    config = withTranslation(config, "ko", { kind: "option", id: "stop" }, "");
    expect(config.localized).toBeUndefined();
    expect(config.options).toEqual([{ id: "go", label: "Ship it", labels: { ko: "내보내기" } }, { id: "stop", label: "Hold" }]);
  });

  it("offers the app's languages and keeps any other the approval was written in", () => {
    expect(approvalLanguages(base, ["en", "ko"])).toEqual(["en", "ko"]);
    expect(approvalLanguages({ ...base, localized: { ja: { title: "出荷?" } } }, ["en", "ko"])).toEqual(["en", "ko", "ja"]);
    expect(approvalLanguages({ options: [{ id: "go", label: "Go", labels: { de: "Los" } }] }, ["en"])).toEqual(["en", "de"]);
  });
});

describe("[TC-PDFLOW-065] agent.judge in the editor", () => {
  it("is offered, starts with two answers that are branches, and shows its prompt on the card", () => {
    expect(NODE_ICONS["agent.judge"]).toBeDefined();
    expect(nodeFields("agent.judge").map((spec) => [spec.name, spec.widget])).toEqual([
      ["session", "session"], ["hostId", "host"], ["prompt", "textarea"], ["choicesFrom", "answersFrom"], ["choices", "judgeChoices"], ["votes", "number"], ["ai", "ai"], ["model", "text"], ["command", "text"], ["cwd", "text"], ["timeoutSec", "number"], ["readOnly", "switch"],
    ]);
    const { definition, id } = addNode(base(), "agent.judge", { position: at, after: "pick" });
    const node = definition.nodes.find((entry) => entry.id === id)!;
    expect(node.config.choices).toEqual([{ id: "yes", description: "" }, { id: "no", description: "" }]);
    expect(definition.edges.at(-1)).toMatchObject({ from: "pick", to: id, when: "success" });
    expect(nextCondition(definition, node)).toBe("yes");
    expect(nodeSummary({ ...node, config: { ...node.config, prompt: "Is  the\nplan fine?" } }, english.workflows, "en")).toBe("Is the plan fine?");
  });

  it("names what is missing until the answers are described, and then parses", () => {
    const { definition, id } = addNode(base(), "agent.judge", { position: at, after: "pick" });
    const fill = (config: Record<string, unknown>) => ({ ...definition, nodes: definition.nodes.map((entry) => (entry.id === id ? { ...entry, config } : entry)) });
    const fields = (value: unknown): string[] => { const parsed = parseWorkflow(value); return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issueField(issue)}`); };
    expect(fields(fill({ prompt: "Ok?", choices: [{ id: "yes", description: "" }, { id: "no", description: "" }] }))).toContain("FIELD_INVALID choices");
    expect(fields(fill({ prompt: "Ok?", choices: [{ id: "yes", description: "Fine" }, { id: "no", description: "Not fine" }] }))).toEqual([]);
  });

  it("has its words in both languages", () => {
    for (const catalog of [english, korean]) {
      const words = catalog.workflows;
      expect((words.nodeTypes as Record<string, { label: string }>)["agent.judge"]?.label).toBeTruthy();
      for (const field of ["prompt", "choices", "timeoutSec"]) expect((words.fields as Record<string, string>)[field], field).toBeTruthy();
      for (const key of ["choiceId", "choiceLabel", "choiceDescription", "choiceDefault", "addChoice", "removeChoice", "defaultJudgeYes", "defaultJudgeNo"]) expect((words.sheet as Record<string, string>)[key], key).toBeTruthy();
      // The line under the answers names the id field by the word its box is labelled with.
      expect(words.fieldRules.choices).toContain(words.sheet.choiceId);
    }
  });

  it("draws a branch with the words a person reads, in their language, and the id where nobody wrote any", () => {
    const words = { approve: "Approve", reject: "Reject", yes: korean.workflows.sheet.defaultJudgeYes, no: korean.workflows.sheet.defaultJudgeNo };
    const { definition, id } = addNode(base(), "agent.judge", { position: at, after: "pick", words });
    const judge = definition.nodes.find((entry) => entry.id === id)!;
    // A new judge says its answers in the editor's language; the ids stay what the model answers with.
    expect(judge.config.choices).toEqual([{ id: "yes", label: korean.workflows.sheet.defaultJudgeYes, description: "" }, { id: "no", label: korean.workflows.sheet.defaultJudgeNo, description: "" }]);
    expect(edgeConditionLabel(judge, "yes", korean.workflows, "ko")).toBe(korean.workflows.sheet.defaultJudgeYes);

    const choices = [
      { id: "ship", description: "Ready", label: "Ship", labels: { ko: korean.workflows.sheet.defaultJudgeYes } },
      { id: "fix-first", description: "Not yet" },
    ];
    const labelled = { type: "agent.judge", config: { choices } };
    expect(edgeConditionLabel(labelled, "ship", english.workflows, "en")).toBe("Ship");
    expect(edgeConditionLabel(labelled, "ship", korean.workflows, "ko")).toBe(korean.workflows.sheet.defaultJudgeYes);
    expect(edgeConditionLabel(labelled, "fix-first", korean.workflows, "ko")).toBe("fix-first");
    expect(edgeConditionLabel(labelled, "failure", english.workflows, "en")).toBe(english.workflows.conditions.failure);
    // A judge answer named like a built-in branch is still the judge's answer.
    expect(edgeConditionLabel({ type: "agent.judge", config: { choices: [{ id: "idle", description: "x" }] } }, "idle", english.workflows, "en")).toBe("idle");
  });
});

describe("[TC-PDFLOW-056] the plan mode's flags are named as the other modes' flags are", () => {
  it("calls the three permission flag fields by one noun, in each language", () => {
    for (const [catalog, nounAt] of [[english, 0], [korean, -1]] as const) {
      const dialog = catalog.aiPrograms.dialog;
      const labels = [dialog.acceptEditsArgs, dialog.planArgs, dialog.bypassArgs];
      // English leads with the noun, Korean ends with it.
      const nouns = new Set(labels.map((label) => label.split(" ").at(nounAt)));
      expect(nouns.size, labels.join(" | ")).toBe(1);
    }
  });
});

describe("[TC-PDFLOW-055] the import says it saves the workflow turned off", () => {
  it("speaks of one workflow, as the sentence after it does", () => {
    // "Turn it on" follows, so the subject is one workflow.
    expect(english.workflows.importDialog.savedOff).toMatch(/^An imported workflow is saved turned off\. Turn it on/);
  });
});

describe("[TC-PDFLOW-073] plan first with bypass on offer is its own mode in the editor", () => {
  it("is a mode of the built-in Claude program, named in each language by what approving the plan does", async () => {
    const { builtinSpec } = await import("../src/lib/workflows/programs");
    expect(builtinSpec("claude")?.planBypassArgs).toEqual(["--permission-mode", "plan", "--allow-dangerously-skip-permissions"]);
    expect(builtinSpec("codex")?.planBypassArgs).toEqual([]);
    for (const catalog of [english, korean]) {
      const modes = catalog.workflows.values.permissionMode as Record<string, string>;
      // Its own label, not the plan's or the bypass's, and one that says the approval matters.
      expect(modes.planBypass).toBeTruthy();
      expect(new Set([modes.plan, modes.bypass, modes.planBypass]).size).toBe(3);
      expect(modes.planBypass).toContain(catalog === english ? "after approval" : "승인하면");
      const dialog = catalog.aiPrograms.dialog;
      const nouns = new Set([dialog.planArgs, dialog.planBypassArgs].map((label) => label.split(" ").at(catalog === english ? 0 : -1)));
      expect(nouns.size).toBe(1);
    }
  });

  it("says under the select that its plan mode does not ask before commands, in each language", () => {
    const claude = { label: "Claude Code", permissions: ["acceptEdits", "plan", "bypass", "planBypass"] };
    for (const catalog of [english, korean]) {
      const copy = catalog.workflows;
      const hint = permissionHint("planBypass", claude, copy);
      expect(hint).toBe(copy.sheet.permissionPlanBypass);
      expect(hint).toContain(catalog === english ? "does not ask before most commands" : "명령과 편집을 실행하기 전에 묻지 않습니다");
      // The other choices keep the general line; a program without modes still says so.
      for (const chosen of ["", "plan"]) expect(permissionHint(chosen, claude, copy)).toBe(copy.sheet.permissionLimits);
      // The mode that never asks has its own line ([TC-PDAUTO-291]).
      expect(permissionHint("bypass", claude, copy)).toBe(copy.sheet.permissionBypass);
      expect(permissionHint("planBypass", { label: "Aider", permissions: [] }, copy)).toContain("Aider");
    }
  });
});

describe("[TC-PDWEB-187] the editor's approval form edits what each answer grants", () => {
  const approval = (options: unknown[], extra: Record<string, unknown> = {}) => ({ type: "approval", config: { title: "Push?", options, ...extra } });

  it("[TC-PDWEB-187] asks which session only once an answer grants something, and drops it when none does", () => {
    expect(nodeFields("approval", approval([{ id: "ship", label: "Ship" }]).config).map((field) => field.name)).not.toContain("session");
    const granting = approval([{ id: "ship", label: "Ship", grants: ["deploy"] }]).config;
    const fields = nodeFields("approval", granting);
    expect(fields.find((field) => field.name === "session")?.widget).toBe("session");
    expect(fieldLabel("approval", "session", english.workflows)).toBe("Session that gets the permissions");
    expect(fieldLabel("approval", "session", korean.workflows)).toBe("권한을 받을 세션");
    // Taking the last grant away takes the session with it: a hidden field the parser still checks is a problem nobody sees.
    const named = { ...granting, session: "pick" };
    expect(configWith("approval", named, "options", [{ id: "ship", label: "Ship" }])).toEqual({ title: "Push?", options: [{ id: "ship", label: "Ship" }] });
  });

  it("[TC-PDWEB-187] takes names as typed, separated by commas or spaces, in lower case", () => {
    expect(grantsOf(" Push-Main, deploy  tag-release,,")).toEqual(["push-main", "deploy", "tag-release"]);
    expect(grantsOf("  ")).toEqual([]);
  });

  it("[TC-PDWEB-187] says what is wrong with a grant under the answers, in both languages", () => {
    const issuesOf = (grants: string[]) => {
      const node = { id: "ask", type: "approval", config: { title: "Push?", options: [{ id: "ship", label: "Ship", grants }] }, position: { x: 0, y: 0 } };
      const parsed = parseWorkflow({
        schema: WORKFLOW_SCHEMA, name: "g", inputs: [],
        nodes: [
          { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
          { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 0 } },
          node,
        ],
        edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "ask", when: "success" }],
      });
      expect(parsed.ok).toBe(false);
      return { issues: parsed.ok ? [] : parsed.issues, node };
    };
    const many = issuesOf(["a", "b", "c", "d", "e", "f", "g", "h", "i"]);
    expect(fieldMessages(many.issues, many.node, "options", english.workflows)).toEqual([english.workflows.issues.GRANTS_INVALID]);
    const named = issuesOf(["Push Main"]);
    expect(fieldMessages(named.issues, named.node, "options", english.workflows)).toEqual([english.workflows.issues.GRANT_NAME_INVALID]);
    expect(fieldMessages(named.issues, named.node, "options", korean.workflows)).toEqual([korean.workflows.issues.GRANT_NAME_INVALID]);
  });
});

describe("[TC-PDWEB-223] the editor's approval form sets a time limit and reminders, and says what is wrong under each", () => {
  const timed = (config: Record<string, unknown>, own: Record<string, unknown> = {}) => {
    const node = { id: "ask", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Ship" }], ...config }, position: { x: 0, y: 0 }, ...own };
    const parsed = parseWorkflow({
      schema: WORKFLOW_SCHEMA, name: "t", inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, node],
      edges: [{ id: "e1", from: "start", to: "ask", when: "success" }],
    });
    return { issues: parsed.ok ? [] : parsed.issues, node };
  };

  it("[TC-PDWEB-223] offers the four settings as numbers, named in both languages, with a hint", () => {
    const fields = nodeFields("approval", { title: "Ship?", options: [] });
    const names = ["timeLimitMinutes", "remindAfterMinutes", "remindEveryMinutes", "remindTimes"];
    expect(fields.filter((field) => names.includes(field.name)).map((field) => [field.name, field.widget])).toEqual(names.map((name) => [name, "number"]));
    expect(names.map((name) => fieldLabel("approval", name, english.workflows))).toEqual(["Time limit (minutes)", "First reminder after (minutes)", "Then remind every (minutes)", "Reminders at most"]);
    expect(names.map((name) => fieldLabel("approval", name, korean.workflows))).toEqual(["답을 기다리는 시간(분)", "첫 다시 알림까지(분)", "그다음 다시 알림 간격(분)", "다시 알림 횟수"]);
    expect(english.workflows.fieldHints.timeLimitMinutes).toMatch(/without an answer and without granting anything/);
    expect(korean.workflows.fieldHints.timeLimitMinutes).toMatch(/답을 고르지 않고 권한도 주지 않습니다/);
  });

  it("[TC-PDWEB-223] each problem lands under its own field, in both languages", () => {
    const incomplete = timed({ remindEveryMinutes: 30 });
    expect(fieldMessages(incomplete.issues, incomplete.node, "remindAfterMinutes", english.workflows)).toEqual([english.workflows.issues.REMIND_INCOMPLETE]);
    expect(fieldMessages(incomplete.issues, incomplete.node, "remindAfterMinutes", korean.workflows)).toEqual(["첫 다시 알림까지의 시간을 정하고, 두 번 이상이면 간격도 정하세요."]);
    const late = timed({ timeLimitMinutes: 30, remindAfterMinutes: 30 });
    expect(fieldMessages(late.issues, late.node, "remindAfterMinutes", english.workflows)).toEqual(["The first reminder would go out after the approval stops waiting."]);
    const both = timed({ timeLimitMinutes: 30 }, { timeoutMs: 60_000 });
    expect(fieldMessages(both.issues, both.node, "timeLimitMinutes", english.workflows)).toEqual([english.workflows.issues.TIME_LIMIT_WITH_TIMEOUT]);
    const bounds = timed({ remindAfterMinutes: 5, remindTimes: 11, remindEveryMinutes: 1 });
    expect(fieldMessages(bounds.issues, bounds.node, "remindTimes", english.workflows)[0]).toMatch(/10/);
    expect(fieldMessages(bounds.issues, bounds.node, "remindEveryMinutes", english.workflows)[0]).toMatch(/5/);
    const named = timed({ timeLimitMinutes: 30, options: [{ id: "timeout", label: "Later" }] });
    expect(fieldMessages(named.issues, named.node, "options", korean.workflows)).toEqual([korean.workflows.issues.TIMEOUT_OPTION_ID]);
  });

  it("[TC-PDWEB-223] names the timeout branch on its edge, and only an approval with a time limit offers it", () => {
    const source = { type: "approval", config: { title: "Ship?", timeLimitMinutes: 30, options: [{ id: "go", label: "Ship" }] } };
    expect(edgeConditionLabel(source, "timeout", english.workflows)).toBe("When time runs out");
    expect(edgeConditionLabel(source, "timeout", korean.workflows)).toBe("시간이 다 되면");
    expect(WORKFLOW_NODE_TYPES.approval?.branches?.(source.config)).toContain("timeout");
    expect(WORKFLOW_NODE_TYPES.approval?.branches?.({ ...source.config, timeLimitMinutes: undefined })).not.toContain("timeout");
  });
});

describe("[TC-PDWEB-241] the claim steps in the editor", () => {
  it("[TC-PDWEB-241] take text, a list of paths and a stage to choose, sit in their own group, and start implementing", () => {
    const set = Object.fromEntries(nodeFields("claim.set").map((spec) => [spec.name, spec.widget]));
    expect(set).toEqual({ session: "session", repo: "text", issue: "text", branch: "text", paths: "lines", stage: "select" });
    expect(Object.fromEntries(nodeFields("claim.check").map((spec) => [spec.name, spec.widget]))).toEqual({ session: "session", repo: "text", paths: "lines" });
    expect(Object.fromEntries(nodeFields("claim.release").map((spec) => [spec.name, spec.widget]))).toEqual({ session: "session", repo: "text" });
    for (const type of ["claim.set", "claim.check", "claim.release"]) {
      expect(paletteGroup(type)).toBe("claims");
      expect(NODE_ICONS[type]).toBeDefined();
    }
    expect(new Set([NODE_ICONS["claim.set"], NODE_ICONS["claim.check"], NODE_ICONS["claim.release"]]).size).toBe(3);
    // The issue key is the run's subject, when it has one; the stage the work usually is in starts chosen.
    const added = addNode(base(), "claim.set", { position: at, after: "pick" });
    expect(added.definition.nodes.find((node) => node.id === added.id)?.config).toEqual({ issue: "{{ subject.key }}", stage: "implement" });
  });

  it("[TC-PDWEB-241] a card names the repository, the issue and the stage in the reader's words", () => {
    const node = { id: "claim", type: "claim.set", config: { repo: "acme/app", issue: "PD-7", stage: "review" }, position: at };
    expect(nodeSummary(node, english.workflows, "en")).toBe("acme/app · PD-7 · Reviewing");
    expect(nodeSummary(node, korean.workflows, "ko")).toBe("acme/app · PD-7 · 검토");
    expect(nodeSummary({ ...node, type: "claim.check", config: { repo: "acme/app", paths: ["src/**", "lib/**"] } }, english.workflows, "en")).toBe("acme/app · src/** lib/**");
    expect(nodeSummary({ ...node, type: "claim.release", config: {} }, english.workflows, "en")).toBe("");
    // An empty repository means a different thing on a check and on a release, and its label says which.
    expect(fieldLabel("claim.check", "repo", english.workflows)).toBe("Repository (empty: this session's claims)");
    expect(fieldLabel("claim.release", "repo", korean.workflows)).toBe(korean.workflows.typeFields["claim.release"].repo);
    expect(fieldLabel("claim.set", "repo", english.workflows)).toBe("Repository");
  });

  it("[TC-PDWEB-241] the length under a field is the claim rule, not the longer room its template has", () => {
    const limits = (type: string) => Object.fromEntries(nodeFields(type).map((spec) => [spec.name, constraintText(spec.field, english.workflows)]));
    expect(limits("claim.set")).toMatchObject({ repo: "Up to 200 characters", issue: "Up to 200 characters", branch: "Up to 200 characters" });
    expect(limits("claim.check").repo).toBe("Up to 200 characters");
    expect(limits("claim.release").repo).toBe("Up to 200 characters");
    // A field without a shorter value rule still names its own bound.
    expect(constraintText({ kind: "template", maxLength: 512 }, english.workflows)).toBe("Up to 512 characters");
    // The list widget says "one per line" under every list; the paths hint does not say it again.
    for (const catalog of [english, korean]) expect(catalog.workflows.fieldRules.paths).not.toContain(catalog.workflows.sheet.onePerLine);
  });
});

describe("[TC-PDWEB-242] every claim word, in both languages", () => {
  it("[TC-PDWEB-242] names the steps, their fields, stages and branches, and says each problem the definition can have", () => {
    const definition = addNode(base(), "claim.check", { position: at, after: "pick" }).definition;
    const node = definition.nodes.at(-1)!;
    const parsed = parseWorkflow({ ...definition, nodes: definition.nodes.map((entry) => (entry.id === node.id ? { ...entry, config: { paths: ["/etc"] } } : entry)) });
    const codes = parsed.ok ? [] : parsed.issues.map((issue) => issue.code);
    expect(codes).toContain("CLAIM_PATHS_NEED_REPO");
    for (const catalog of [english, korean]) {
      const words = catalog.workflows;
      for (const type of ["claim.set", "claim.check", "claim.release"]) {
        const entry = (words.nodeTypes as Record<string, { label: string; description: string }>)[type];
        expect(entry?.label && entry.description, type).toBeTruthy();
      }
      for (const field of ["repo", "issue", "branch", "paths", "stage"]) expect((words.fields as Record<string, string>)[field], field).toBeTruthy();
      expect(Object.keys(words.values.stage).sort()).toEqual(["implement", "merge", "plan", "review"]);
      expect(words.conditions.clear && words.conditions.overlap).toBeTruthy();
      expect(words.editor.groups.claims).toBeTruthy();
      for (const code of ["CLAIM_REPO_INVALID", "CLAIM_PATH_INVALID", "CLAIM_PATHS_TOO_MANY", "CLAIM_ISSUE_INVALID", "CLAIM_BRANCH_INVALID", "CLAIM_PATHS_NEED_REPO"]) {
        expect(issueText({ code }, words), code).not.toBe(words.issues.other);
      }
      // Nothing is blocked: the step that sets a claim says so where a person picks it.
      expect(words.nodeTypes["claim.set"].description).toMatch(catalog === english ? /Nothing is blocked/ : /막히는 것은 없습니다/);
    }
    expect(english.workflows.values.stage).toEqual(english.claims.stage);
    expect(korean.workflows.values.stage).toEqual(korean.claims.stage);
  });
});
