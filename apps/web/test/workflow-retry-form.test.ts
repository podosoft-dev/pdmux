import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowNode } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { PENDING_LIMITS, PENDING_START, pendingOf, pendingProblems, pendingShown, retryShown, withPending, withPendingPart, withRetryPart } from "../src/lib/workflows/retry-form";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const PENDING = { exitCodes: [75], everySec: 60, limitMinutes: 120 };
/** A command step whose `retry` holds what a test gives it, as a saved file may. */
const step = (retry?: Record<string, unknown>): WorkflowNode => ({ id: "deploy", type: "host.exec", config: { command: "deploy.sh" }, position: { x: 0, y: 0 }, ...(retry ? { retry } : {}) }) as unknown as WorkflowNode;

function panel(node: WorkflowNode): string {
  page.data = { locale: "en", messages: english };
  const editor = new WorkflowEditor({ schema: "pdmux.workflow/v1", name: "Flow", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, node], edges: [{ id: "e1", from: "start", to: node.id, when: "success" }] } as never);
  return render(NodePanel, { props: { editor, nodeId: node.id, hosts: [], editable: true, placement: "side", onDeleteNode: () => {}, onCancel: () => {}, onApply: () => {} } as never }).body;
}
const box = (html: string, id: string): string => html.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`, "u"))?.[0] ?? "";

describe("[TC-PDWEB-528] trying again and waiting to look again do not need each other", () => {
  it("[TC-PDWEB-528] clearing the attempts takes the attempts and their delay away, and nothing else", () => {
    expect(withRetryPart(step({ attempts: 3, delayMs: 2_000, pending: PENDING }), "attempts", "").retry).toEqual({ pending: PENDING });
    expect(withRetryPart(step({ attempts: 3, delayMs: 2_000 }), "attempts", "")).not.toHaveProperty("retry");
    expect(withRetryPart(step({ pending: PENDING }), "attempts", "").retry).toEqual({ pending: PENDING });
  });

  it("[TC-PDWEB-528] typing a number keeps the rest: the first one brings a delay, a later one leaves it", () => {
    expect(withRetryPart(step(), "attempts", "2").retry).toEqual({ attempts: 2, delayMs: 5_000 });
    expect(withRetryPart(step({ pending: PENDING }), "attempts", "2").retry).toEqual({ pending: PENDING, attempts: 2, delayMs: 5_000 });
    expect(withRetryPart(step({ attempts: 1, delayMs: 900, pending: PENDING }), "attempts", "4").retry).toEqual({ pending: PENDING, attempts: 4, delayMs: 900 });
    expect(withRetryPart(step({ attempts: 1, delayMs: 900, pending: PENDING }), "delayMs", "1200").retry).toEqual({ pending: PENDING, attempts: 1, delayMs: 1_200 });
    expect(withRetryPart(step({ attempts: 1, delayMs: 900 }), "delayMs", "").retry).toEqual({ attempts: 1, delayMs: 0 });
  });

  it("[TC-PDWEB-528] a step that only waits shows two empty boxes, the delay closed until there is an attempt", () => {
    expect(retryShown(step({ pending: PENDING }))).toEqual({ attempts: "", delayMs: "" });
    expect(retryShown(step({ attempts: 0, delayMs: 0 }))).toEqual({ attempts: "0", delayMs: "0" });
    const html = panel(step({ pending: PENDING }));
    for (const id of ["node-retry-attempts", "node-retry-delay"]) {
      expect(box(html, id), id).toMatch(/^<input/u);
      expect(box(html, id), id).not.toContain("undefined");
    }
    expect(box(html, "node-retry-delay")).toMatch(/\sdisabled(?!:)/u);
    expect(box(panel(step({ attempts: 1, delayMs: 900 })), "node-retry-delay")).not.toMatch(/\sdisabled(?!:)/u);
  });
});

describe("[TC-PDWEB-527] running a command again until it is ready, in the editor", () => {
  const typed = (exitCodes: string, everySec = "60", limitMinutes = "120"): WorkflowNode =>
    withPendingPart(withPendingPart(withPendingPart(withPending(step({ attempts: 1, delayMs: 900 }), { ...PENDING_START }), "exitCodes", exitCodes), "everySec", everySec), "limitMinutes", limitMinutes);
  const wrong = (node: WorkflowNode): string[] => [...pendingProblems(node)].sort();

  it("[TC-PDWEB-527] what is typed becomes the setting, beside the attempts, and switching it off takes only it away", () => {
    expect(typed("75, 3 ,4").retry).toEqual({ attempts: 1, delayMs: 900, pending: { exitCodes: [75, 3, 4], everySec: 60, limitMinutes: 120 } });
    expect(withPending(typed("75"), null).retry).toEqual({ attempts: 1, delayMs: 900 });
    expect(withPending(step({ pending: PENDING }), null)).not.toHaveProperty("retry");
    expect(pendingShown(typed("75,3"))).toEqual({ exitCodes: "75, 3", everySec: "60", limitMinutes: "120" });
    expect(pendingShown(step({ attempts: 1, delayMs: 900 }))).toBeNull();
  });

  it("[TC-PDWEB-527] each limit is held at both ends, and a value past one is kept and shown", () => {
    const eight = "1,2,3,4,5,6,7,255";
    expect(PENDING_LIMITS).toEqual({ exitCodes: { most: 8, min: 1, max: 255 }, everySec: { min: 30, max: 3_600 }, limitMinutes: { min: 1, max: 10_080 } });
    for (const node of [typed(eight, "30", "1"), typed("1", "3600", "10080")]) expect(wrong(node)).toEqual([]);
    for (const codes of ["", "0", "256", "1.5", "ready", `${eight},9`]) expect(wrong(typed(codes)), codes).toEqual(["exitCodes"]);
    for (const every of ["", "29", "3601", "60.5"]) expect(wrong(typed("75", every)), every).toEqual(["everySec"]);
    for (const limit of ["", "0", "10081"]) expect(wrong(typed("75", "60", limit)), limit).toEqual(["limitMinutes"]);
    expect(pendingShown(typed("ready", "29"))).toEqual({ exitCodes: "ready", everySec: "29", limitMinutes: "120" });
    expect(pendingOf(typed("75", ""))).toEqual({ exitCodes: [75], limitMinutes: 120 });
    // Nothing is guessed for the author: switched on, it asks for the exit code.
    expect(wrong(withPending(step(), { ...PENDING_START }))).toEqual(["exitCodes"]);
  });

  it("[TC-PDWEB-527] what the form lets through a save takes, and what it marks a save refuses", () => {
    const saved = (node: WorkflowNode) => {
      const command = { ...node, config: { hostId: "11111111-1111-4111-8111-111111111111", command: "deploy.sh" } };
      return parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, command], edges: [{ id: "e1", from: "start", to: node.id, when: "success" }] }).ok;
    };
    for (const node of [typed("1,2,3,4,5,6,7,255", "30", "1"), typed("1", "3600", "10080"), withRetryPart(typed("75"), "attempts", "")]) expect([wrong(node), saved(node)]).toEqual([[], true]);
    for (const node of [typed(""), typed("256"), typed("75", "29"), typed("75", "60", "10081"), typed("ready")]) expect([wrong(node).length, saved(node)]).toEqual([1, false]);
  });

  it("[TC-PDWEB-527] the form says the limits before a save, and the two new failures are sentences in both languages", () => {
    const html = panel(typed("300", "29"));
    const rule = (part: string): string => html.match(new RegExp(`<p[^>]*data-testid="workflow-pending-${part}-rule"[^>]*>`, "u"))?.[0] ?? "";
    expect(["exitCodes", "everySec", "limitMinutes"].map((part) => [rule(part).includes("text-status-danger"), rule(part).includes('data-bad="true"')])).toEqual([[true, true], [true, true], [false, false]]);
    expect(panel({ ...step(), type: "delay", config: { ms: 1_000 } } as WorkflowNode)).not.toContain('data-testid="workflow-pending"');
    for (const code of ["SETTING_TOO_LONG", "EXEC_PENDING_TIMEOUT"] as const) {
      expect(english.workflows.runView.codes[code], code).toMatch(/^[A-Z].*\.$/u);
      expect(korean.workflows.runView.codes[code], code).toMatch(/\p{Script=Hangul}.*\.$/u);
    }
  });
});

describe("[TC-PDWEB-529] where a command of the clean-up runs", () => {
  it("[TC-PDWEB-529] both languages say that a picked session's host will do", () => {
    expect(english.workflows.issues.CLEANUP_HOST_REQUIRED).toContain("the host of a picked session");
    expect(korean.workflows.issues.CLEANUP_HOST_REQUIRED).toContain(korean.workflows.sheet.cleanupSession);
  });
});
