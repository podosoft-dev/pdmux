import { parseWorkflow, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const at = { x: 0, y: 0 };
const languages = [["en", en], ["ko", ko]] as const;

function panel(locale: string, messages: unknown): string {
  page.data = { locale, messages };
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Suite", inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "suite", type: "host.exec", config: { hostId: "11111111-1111-4111-8111-111111111111", command: "suite", detached: true, timeLimitMinutes: 180 }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "suite", when: "success" }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const nothing = (): void => undefined;
  return render(NodePanel, { props: { editor: new WorkflowEditor(parsed.definition), nodeId: "suite", hosts: [], editable: true, onDeleteNode: nothing, onCancel: nothing, onApply: nothing } }).body;
}

describe("[TC-PDWEB-553] the settings of a command that runs apart from its step", () => {
  it.each(languages)("have names and rules of their own, and none of a step that waits for a person (%s)", (locale, copy) => {
    const body = panel(locale, copy);
    const { typeFields, typeFieldRules, typeFieldHints, fieldRules, fieldHints } = copy.workflows;
    // What the switch is good for stands behind the circled i, what its limit does on the page.
    const own = { ...typeFieldHints["host.exec"], ...typeFieldRules["host.exec"] };
    for (const name of ["detached", "timeLimitMinutes"] as const) {
      expect(WORKFLOW_NODE_TYPES["host.exec"]!.fields).toHaveProperty(name);
      expect(body).toContain(typeFields["host.exec"][name]);
      expect(body).toContain(own[name]);
    }
    // ⚠ A step without words of its own takes the field's shared ones, and those speak of an answer somebody is asked for.
    expect(body).not.toContain(fieldRules.timeLimitMinutes);
    expect(body).not.toContain(fieldHints.timeLimitMinutes);
    expect(body.split('data-testid="info-hint"').length - 1).toBe(3);
  });
});
