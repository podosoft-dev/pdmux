import { render } from "svelte/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { WorkflowStepView } from "../src/lib/workflows/types";

// `page.data` is read lazily by `getI18n`, so the catalogue is filled in before the first render.
const state = vi.hoisted(() => ({ messages: undefined as unknown }));
vi.mock("$app/state", () => ({
  page: {
    url: new URL("http://localhost/"),
    get data() {
      return { locale: "en", messages: state.messages };
    },
  },
}));

const text = (html: string): string => html.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("[TC-PDWEB-118] an internal code never leads the message", () => {
  beforeAll(async () => {
    const { loadMessages } = await import("../src/lib/i18n/messages");
    state.messages = await loadMessages("en");
  });

  it("a failed step with a code and no message says a sentence first", async () => {
    const { default: RunStepDetail } = await import("../src/lib/workflows/components/run-step-detail.svelte");
    const step = {
      id: "s1", nodeId: "n1", nodeType: "command", status: "failed", attempt: 1, branch: null, code: "WORKFLOW_STEP_EXIT",
      message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true,
      createdAt: "2026-12-12T00:00:00Z", startedAt: null, finishedAt: null,
    } as WorkflowStepView;
    const { body } = render(RunStepDetail, { props: { step, node: null, session: null, now: Date.now() } });
    const message = text(body.slice(body.indexOf('data-testid="workflow-step-message"')));
    expect(message, message).toContain("WORKFLOW_STEP_EXIT");
    expect(message.replace(/^[^>]*>\s*/, "").startsWith("WORKFLOW_STEP_EXIT"), message).toBe(false);
  });

  it("a machine error with an unknown code says a sentence, and the code follows", async () => {
    const { VmPowerController } = await import("../src/lib/vm/power-controller.svelte");
    const power = new VmPowerController({ refresh: async () => undefined, messages: () => state.messages as never, canManage: () => false });
    const parts = power.explain("VM_SOMETHING_NEW");
    expect(parts.text).not.toBe("VM_SOMETHING_NEW");
    expect(parts.text.startsWith("VM_")).toBe(false);
    expect(parts.text.length).toBeGreaterThan(10);
    expect(parts.detail).toBe("VM_SOMETHING_NEW");
    expect(power.explain("VM_OPERATION_IN_PROGRESS").detail).toBeNull();
  });
});
