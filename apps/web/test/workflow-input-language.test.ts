import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import WorkflowSettings from "../src/lib/workflows/components/workflow-settings.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import type { WorkflowDetail } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

describe("[TC-PDWEB-582] the workflow input editor", () => {
  for (const [locale, messages] of [["ko", ko], ["en", en]] as const) {
    it(`[TC-PDWEB-582] ${locale} names both boolean defaults and leaves an absent one distinct`, () => {
      page.data = { locale, messages };
      const inputs = [undefined, true, false].map((value, index) => ({
        key: `input${index}`, label: `My choice ${index}`, type: "boolean", ...(value === undefined ? {} : { default: value }),
      }));
      const parsed = parseWorkflow({
        schema: WORKFLOW_SCHEMA, name: "Pick", inputs, nodes: [{ id: "start", type: "trigger.manual", config: {} }], edges: [],
      });
      if (!parsed.ok) throw new Error("fixture does not parse");
      const editor = new WorkflowEditor(parsed.definition);
      const detail = { id: "w1", enabled: true, definition: parsed.definition, webhook: null } as unknown as WorkflowDetail;
      const html = render(WorkflowSettings, { props: { editor, detail, hosts: [], editable: true, canManage: true, onEnabledChange: async () => {} } }).body;
      const labels = [messages.workflows.settings.inputUnset, messages.workflows.run.yes, messages.workflows.run.no];
      for (const [index, label] of labels.entries()) {
        const text = html.split(`id="input-default-${index}"`)[1]?.split("</button>")[0]?.replace(/^[^>]*>|<[^>]+>/g, "").trim();
        expect(text).toBe(label);
      }
      expect(editor.draft.inputs).toEqual(inputs);
    });
  }
});
