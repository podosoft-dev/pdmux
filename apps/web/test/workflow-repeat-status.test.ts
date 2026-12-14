import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { statusKind, stepShownStatus } from "../src/lib/workflows/run-model";
import { statusIcon } from "../src/lib/workflows/status-icons";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

/** A repeat group's row after its last pass took "again": it left by its out-of-passes branch. */
const spent: WorkflowStepView = {
  id: "s-review", nodeId: "review", nodeType: "repeat", status: "succeeded", attempt: 1, branch: "exhausted", code: null, message: null,
  output: { pass: 3, max: 3 }, hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true,
  createdAt: "2026-12-14T01:00:00.000Z", startedAt: "2026-12-14T01:00:00.000Z", finishedAt: "2026-12-14T01:03:00.000Z",
};

/** The words on every status chip a drawn body holds. */
const chips = (body: string): string[] =>
  [...body.replace(/<!--[\s\S]*?-->/g, "").matchAll(/data-testid="workflow-step-status"[^>]*data-status="([^"]+)"[\s\S]*?<\/svg>([^<]*)</g)].map((match) => `${match[1]}:${(match[2] ?? "").trim()}`);

describe("[TC-PDFLOW-312] a repeat group that ran out of passes says so, in a state word", () => {
  it("shows the out-of-passes state, not a success, for the group that left by that branch", () => {
    expect(stepShownStatus("succeeded", "repeat", "exhausted")).toBe("out-of-passes");
    // Leaving by `done`, a plain step and a group still running keep their own state.
    expect(stepShownStatus("succeeded", "repeat", "done")).toBe("succeeded");
    expect(stepShownStatus("succeeded", "notify", "exhausted")).toBe("succeeded");
    expect(stepShownStatus("running", "repeat", "exhausted")).toBe("running");
    expect(stepShownStatus("succeeded", "repeat")).toBe("succeeded");
    // The run's own state is what calls the person; this chip is neither the success nor a warning.
    expect(statusKind("out-of-passes")).toBe("idle");
    expect(statusIcon("out-of-passes")).not.toBe(statusIcon("succeeded"));
  });

  it("the step detail and the timeline draw the one status word, in both languages", () => {
    const now = Date.parse("2026-12-14T01:10:00Z");
    for (const [locale, messages] of [["en", english], ["ko", korean]] as const) {
      page.data = { locale, messages };
      const word = messages.workflows.stepStatus["out-of-passes"];
      // A state, said as one: not the branch's condition ("When ..."), not the success word.
      expect(word).not.toBe(messages.workflows.conditions.exhausted);
      const detail = render(RunStepDetail, { props: { step: spent, node: null, session: null, now } }).body;
      const timeline = render(RunTimeline, { props: { steps: [spent], definition: null, selected: null, now, onSelect: () => undefined } }).body;
      expect(chips(detail)).toEqual([`out-of-passes:${word}`]);
      expect(chips(timeline)).toEqual([`out-of-passes:${word}`]);
    }
  });
});
