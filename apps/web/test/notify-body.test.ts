import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

function step(output: Record<string, unknown> | null): WorkflowStepView {
  return {
    id: "s-tell", nodeId: "tell", nodeType: "notify", status: "succeeded", attempt: 1, branch: null, code: null, message: null, output,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-16T01:00:00.000Z",
    startedAt: "2026-12-16T01:00:00.000Z", finishedAt: "2026-12-16T01:00:01.000Z",
  };
}
const draw = (output: Record<string, unknown> | null): string => render(RunStepDetail, { props: { step: step(output), node: null, session: null, now: Date.parse("2026-12-16T01:10:00Z") } }).body;

describe("[TC-PDNOTIFY-059] the run page shows the whole body a notify step sent, folded", () => {
  it("[TC-PDNOTIFY-059] has a folded block with the message and no raw message or truncated row beside it", () => {
    const body = draw({ title: "Done", message: "line one\nline two" });
    expect(body).toContain('data-testid="workflow-step-sent-body"');
    expect(body).toContain("<details");
    expect(body).toContain("Text that was sent");
    expect(body).toContain("line one\nline two");
    expect(body).not.toContain('data-testid="workflow-step-sent-body-cut"');
    // The title stays a row of the output; the message is not drawn twice.
    expect(body.split("line one").length).toBe(2);
  });

  it("[TC-PDNOTIFY-059] says that a cut body is cut, and draws nothing for a step that sent no body", () => {
    const cut = draw({ title: "Done", message: "x".repeat(50), truncated: true });
    expect(cut).toContain('data-testid="workflow-step-sent-body-cut"');
    expect(cut).toContain("16,384");
    expect(draw({ title: "Done" })).not.toContain("workflow-step-sent-body");
    expect(draw({ title: "Done", held: true, sent: false })).not.toContain("workflow-step-sent-body");
    // Both languages have both sentences.
    for (const catalogue of [english, korean]) expect(catalogue.workflows.runView.sentBody && catalogue.workflows.runView.sentBodyCut).toBeTruthy();
    expect(korean.workflows.runView.sentBody).not.toBe(english.workflows.runView.sentBody);
  });
});

describe("[TC-PDWEB-453] the body is plain text", () => {
  it("[TC-PDWEB-453] draws markup in the message as text, inside a pre that wraps", () => {
    const body = draw({ title: "Done", message: '<img src=x onerror="alert(1)"> **bold** [a](https://evil.example)' });
    expect(body).not.toContain("<img");
    expect(body).toContain("&lt;img");
    expect(body).toContain("**bold**");
    expect(body).not.toContain("<strong>");
    expect(body).toMatch(/<pre[^>]*whitespace-pre-wrap[^>]*wrap-anywhere[^>]*data-testid="workflow-step-sent-body-text"/);
  });
});
