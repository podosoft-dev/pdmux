import { WORKFLOW_SCHEMA, parseWorkflow } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import WorkflowSettings from "../src/lib/workflows/components/workflow-settings.svelte";
import type { WorkflowDetail } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

function panel(): string {
  page.data = { locale: "en", messages: english };
  const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Touch", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {} }], edges: [] });
  if (!parsed.ok) throw new Error("fixture does not parse");
  const detail = { id: "w1", enabled: true, definition: parsed.definition, webhook: null } as unknown as WorkflowDetail;
  return render(WorkflowSettings, { props: { editor: new WorkflowEditor(parsed.definition), detail, hosts: [], editable: true, canManage: true, onEnabledChange: async () => {} } }).body;
}

const tag = (html: string, marker: string): string => html.match(new RegExp(`<[^>]*${marker}[^>]*>`))?.[0] ?? "";

describe("[TC-PDWEB-340] the workflow settings' own controls are 44px on a coarse pointer", () => {
  it("[TC-PDWEB-340] the switches have a 44px hit area, and the number input and the cancel select grow to 44px", () => {
    const html = panel();
    for (const id of ["workflow-enabled", "workflow-layout-auto", "workflow-allow-bypass"]) expect(tag(html, `id="${id}"`), id).toContain("tap-area");
    expect(tag(html, 'id="workflow-max-runs"')).toContain("tap-target");
    expect(tag(html, 'id="workflow-on-cancel"')).toContain("tap-target");
  });
});
