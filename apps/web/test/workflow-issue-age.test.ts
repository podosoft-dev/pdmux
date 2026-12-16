import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { withCreatedAfterEnabled } from "../src/lib/workflows/issue-skip-form";
import { skipOf, withSkip, type SkipForm } from "../src/lib/workflows/node-form";
import { issueStepSentence } from "../src/lib/workflows/queue-text";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const at = { x: 0, y: 0 };
const languages = [["en", en], ["ko", ko]] as const;

function panel(skip: Record<string, unknown>, locale: string, messages: unknown, enabledAt?: string | null): string {
  page.data = { locale, messages };
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Queue", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip }, position: at }],
    edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const nothing = (): void => undefined;
  return render(NodePanel, { props: { editor: new WorkflowEditor(parsed.definition), nodeId: "find", hosts: [], editable: true, enabledAt, onDeleteNode: nothing, onCancel: nothing, onApply: nothing } }).body;
}

describe("[TC-PDWEB-433] only the issues made since the workflow was turned on", () => {
  it("[TC-PDWEB-433] the switch and its words are there in both languages, with the time only while it is on", () => {
    for (const [locale, messages] of languages) {
      const copy = messages.workflows.sheet;
      const off = panel({ held: "any" }, locale, messages, "2026-12-15T03:00:00.000Z");
      expect(off).toContain(copy.skipCreated);
      expect(off).toContain(copy.skipCreatedHint);
      expect(off).not.toContain("workflow-skip-created-at");
      const on = panel({ createdBefore: "enabled" }, locale, messages, "2026-12-15T03:00:00.000Z");
      expect(on).toContain("workflow-skip-created-at");
      expect(on).toContain("2026");
      expect(panel({ createdBefore: "enabled" }, locale, messages, null)).toContain(copy.skipCreatedNever);
      // A run's own page does not know the workflow's time.
      expect(panel({ createdBefore: "enabled" }, locale, messages)).not.toContain("workflow-skip-created-at");
    }
    expect(ko.workflows.sheet.skipCreated).toMatch(/[\uac00-\ud7a3]/);
  });

  it("[TC-PDWEB-433] the switch writes the key and takes it out, and another change keeps it", () => {
    const rule = skipOf({ held: "any", createdBefore: "enabled" }) as SkipForm;
    expect(withSkip(rule, "cooldownMinutes", 10)).toEqual({ held: "any", createdBefore: "enabled", cooldownMinutes: 10 });
    expect(withCreatedAfterEnabled(rule, false)).toEqual({ held: "any" });
    expect(withCreatedAfterEnabled({ held: "any" }, true)).toEqual({ held: "any", createdBefore: "enabled" });
  });

  it("[TC-PDWEB-433] the run page says why nothing was found, and counts the older ones", () => {
    for (const [locale, messages] of languages) {
      const copy = messages.workflows;
      const say = (output: Record<string, unknown>) => issueStepSentence(output, copy as never, () => "TIME");
      expect(say({ found: false, enabledAt: null }), locale).toBe(copy.skipped.neverEnabled);
      expect(say({ found: false, enabledAt: "2026-12-15T03:00:00.000Z" }), locale).toBe(copy.skipped.sinceEnabled.replace("{time}", "TIME"));
      expect(say({ found: false, skipped: { total: 2, reasons: { created: 2 }, keys: [] } }), locale).toContain(copy.skipped.reason.created.replace("{count}", "2"));
      expect(say({ found: false }), locale).toBeNull();
    }
  });
});
