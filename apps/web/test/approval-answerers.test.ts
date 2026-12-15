/**
 * Who may answer an approval, as a card shows it to a reader who may not
 * (src/lib/workflows/run-model.ts `approvalOfStep`, `approvalAnswerersText`).
 */
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { approvalAnswerersText, approvalOfStep } from "../src/lib/workflows/run-model";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const run = { id: "run-1", workflowId: "wf-1", workflowName: "Release" };
const step = (answer?: WorkflowStepView["answer"]): WorkflowStepView =>
  ({
    id: "step-1",
    nodeId: "ask",
    nodeType: "approval",
    status: "waiting",
    waitingFor: "approval",
    decision: null,
    output: { title: "Ship?", options: [{ id: "go", label: "Ship" }] },
    createdAt: "2026-12-15T00:00:00.000Z",
    deadlineAt: null,
    ...(answer ? { answer } : {}),
  }) as WorkflowStepView;

describe("[TC-PDWEB-379] an approval card says who may answer it to a reader who may not", () => {
  it("names the people the server named and an administrator, in the reader's language, without working it out itself", () => {
    const approval = approvalOfStep(step({ yours: false, who: ["Owner", "Reviewer"] }), run);
    expect(approval?.answer).toEqual({ yours: false, who: ["Owner", "Reviewer"] });
    expect(approvalAnswerersText(approval ?? {}, "en", en.workflows.approval)).toBe("Only Owner, Reviewer, or a fleet administrator can answer this approval.");
    // The Korean is the catalogue's sentence around the platform's own list of the same three.
    const koWho = new Intl.ListFormat("ko", { type: "disjunction" }).format(["Owner", "Reviewer", ko.workflows.approval.administrator]);
    expect(approvalAnswerersText(approval ?? {}, "ko", ko.workflows.approval)).toBe(ko.workflows.approval.othersAnswer.replace("{who}", koWho));
  });

  it("keeps the buttons for a reader who may, and where the server did not say", () => {
    expect(approvalAnswerersText(approvalOfStep(step({ yours: true, who: ["Owner"] }), run) ?? {}, "en", en.workflows.approval)).toBeNull();
    expect(approvalAnswerersText(approvalOfStep(step(), run) ?? {}, "en", en.workflows.approval)).toBeNull();
  });
});
