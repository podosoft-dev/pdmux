import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { noticeHoldSentence } from "../src/lib/workflows/notice-hold";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const HELD = { title: "Waiting", held: true, sent: false, lastSentAt: "2026-12-14T01:00:00.000Z", heldCount: 35 };
const SENT = { title: "Waiting", held: false, heldBefore: 35 };
const time = (iso: string): string => `at ${iso.slice(11, 16)}`;

function step(output: Record<string, unknown> | null): WorkflowStepView {
  return {
    id: "s-tell", nodeId: "tell", nodeType: "notify", status: "succeeded", attempt: 1, branch: null, code: null, message: null, output,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-14T01:00:00.000Z",
    startedAt: "2026-12-14T01:00:00.000Z", finishedAt: "2026-12-14T01:00:01.000Z",
  };
}

describe("[TC-PDWEB-281] the run page says a notification was held back, when the last one went out and how many were held", () => {
  it("says it in English and in Korean, and says nothing for a step that was not held", () => {
    expect(noticeHoldSentence("notify", HELD, english.workflows.runView, time)).toBe("Not sent: a notification with the same key was sent at at 01:00. Held since then: 35.");
    const ko = noticeHoldSentence("notify", HELD, korean.workflows.runView, time);
    expect(ko).toContain("35");
    expect(ko).not.toBe(noticeHoldSentence("notify", HELD, english.workflows.runView, time));
    expect(noticeHoldSentence("notify", SENT, english.workflows.runView, time)).toBe("Sent. Held since the last one: 35.");
    expect(noticeHoldSentence("notify", { title: "x", held: false, heldBefore: 0 }, english.workflows.runView, time)).toBeNull();
    expect(noticeHoldSentence("notify", { title: "x" }, english.workflows.runView, time)).toBeNull();
    expect(noticeHoldSentence("notify", null, english.workflows.runView, time)).toBeNull();
    // A dry run's record is not a send that held anything.
    expect(noticeHoldSentence("notify", { held: false, sent: false, heldBefore: 3 }, english.workflows.runView, time)).toBeNull();
    expect(noticeHoldSentence("host.exec", HELD, english.workflows.runView, time)).toBeNull();
  });

  it("draws the sentence in the step's detail", () => {
    const now = Date.parse("2026-12-14T01:10:00Z");
    const held = render(RunStepDetail, { props: { step: step(HELD), node: null, session: null, now } }).body;
    expect(held).toContain('data-testid="workflow-step-notice-hold"');
    expect(held).toContain("Held since then: 35.");
    expect(render(RunStepDetail, { props: { step: step({ title: "Waiting" }), node: null, session: null, now } }).body).not.toContain("workflow-step-notice-hold");
  });

  it("has a sentence in both languages for the two refusals a notify step can get at save", () => {
    for (const catalogue of [english, korean]) {
      for (const code of ["TEMPLATE_NOTIFY_OUTSIDE", "NOTIFY_HOLD_INCOMPLETE"] as const) expect(catalogue.workflows.issues[code], code).toBeTruthy();
    }
    expect(korean.workflows.issues.TEMPLATE_NOTIFY_OUTSIDE).not.toBe(english.workflows.issues.TEMPLATE_NOTIFY_OUTSIDE);
  });
});
