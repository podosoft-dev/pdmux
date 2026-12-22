/** Which host a "pick a session" step tries first, in the editor: one choice, told by its own words. */
import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { addNode } from "../src/lib/workflows/graph";
import { choiceDefault, choiceWritten, configWith, fieldLabel, nodeFields } from "../src/lib/workflows/node-form";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };
const nothing = (): void => undefined;
const orderOf = (type: string) => nodeFields(type).find((spec) => spec.name === "order")!;

/** The panel of a step, with `config` on its own. */
function drawn(type: string, config: Record<string, unknown>): string {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "W", inputs: [], edges: [{ id: "e", from: "start", to: "step", when: "success" }],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "step", type, config, position: at }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const body = render(NodePanel, { props: { editor: new WorkflowEditor(parsed.definition), nodeId: "step", hosts: [], editable: true, onDeleteNode: nothing, onCancel: nothing, onApply: nothing } }).body;
  return body.slice(body.indexOf('data-field="order"')).split('data-testid="workflow-field"')[0]!;
}

describe("[TC-PDAUTO-504] the editor offers the orders of hosts", () => {
  it("[TC-PDAUTO-504] as one choice, beside the hosts it orders", () => {
    const names = nodeFields("session.pick").map((spec) => spec.name);
    expect(names.slice(names.indexOf("hostIds"), names.indexOf("keepFree"))).toEqual(["hostIds", "tags", "order", "prefer"]);
    expect([orderOf("session.pick").widget, orderOf("session.pick").field.values]).toEqual(["select", ["listed", "leastRecent", "mostRemaining"]]);
    for (const catalog of [english, korean]) {
      const label = fieldLabel("session.pick", "order", catalog.workflows as never);
      expect(label).not.toBe(catalog.workflows.fields.order);
      const { listed, leastRecent, mostRemaining } = catalog.workflows.values.order;
      expect(new Set([label, listed, leastRecent, mostRemaining]).size).toBe(4);
    }
  });

  it("[TC-PDAUTO-504] shows the order that is set, and writes it", () => {
    expect(drawn("session.pick", { want: "shell", order: "leastRecent" })).toContain(english.workflows.values.order.leastRecent);
    expect(configWith("session.pick", { want: "shell" }, "order", choiceWritten("order", "leastRecent"))).toEqual({ want: "shell", order: "leastRecent" });
  });
});

describe("[TC-PDAUTO-505] the editor leaves a step without an order as it is", () => {
  it("[TC-PDAUTO-505] shows the list's order as chosen, offers no third choice, and writes nothing for it", () => {
    const panel = drawn("session.pick", { want: "shell" });
    expect(panel).toContain(english.workflows.values.order.listed);
    expect(panel).not.toContain(english.workflows.sheet.unset);
    expect(choiceDefault(orderOf("session.pick"))).toBe("listed");
    expect(configWith("session.pick", { want: "shell", order: "leastRecent" }, "order", choiceWritten("order", "listed"))).toEqual({ want: "shell" });
    const placed = addNode({ schema: WORKFLOW_SCHEMA, name: "Q", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }], edges: [] }, "session.pick", { position: at, after: "start" });
    expect(placed.definition.nodes.find((node) => node.id === placed.id)?.config).not.toHaveProperty("order");
  });

  it("[TC-PDAUTO-505] the order issues are taken in keeps its own choices, with none set until somebody sets one", () => {
    expect(choiceDefault(orderOf("issue.find"))).toBeUndefined();
    expect(drawn("issue.find", { connection: "tracker", project: "acme/app" })).toContain(english.workflows.sheet.unset);
    for (const order of orderOf("issue.find").field.values!) expect(choiceWritten("order", order)).toBe(order);
  });
});

it("[TC-PDAUTO-716] offers account holds with a program and keeps false until the program is cleared", () => {
  const fields = (config: Record<string, unknown>) => nodeFields("session.pick", config).find(({ name }) => name === "holdAccount");
  expect(fields({ want: "shell" })).toBeUndefined();
  const configured = { want: "shell", program: "claude" };
  expect(fields(configured)?.widget).toBe("switch");
  const shared = configWith("session.pick", configured, "holdAccount", false);
  expect(configWith("session.pick", shared, "order", "mostRemaining")).toEqual({ ...configured, holdAccount: false, order: "mostRemaining" });
  expect(configWith("session.pick", shared, "program", undefined)).toEqual({ want: "shell" });
});

it("[TC-PDAUTO-712] sets and clears a chosen pool and per-host limit without rewriting older picks", () => {
  const fields = nodeFields("session.pick");
  const offered = fields.find((field) => field.name === "offered")!;
  expect(choiceDefault(offered)).toBe("available");
  expect(offered.field.values).toEqual(["available", "chosen"]);
  expect(fields.find((field) => field.name === "maxPerHost")?.widget).toBe("number");
  const chosen = configWith("session.pick", { want: "shell" }, "offered", choiceWritten("offered", "chosen"));
  const limited = configWith("session.pick", chosen, "maxPerHost", 1);
  expect(limited).toEqual({ want: "shell", offered: "chosen", maxPerHost: 1 });
  const reset = configWith("session.pick", limited, "offered", choiceWritten("offered", "available"));
  expect(configWith("session.pick", reset, "maxPerHost", undefined)).toEqual({ want: "shell" });
});
