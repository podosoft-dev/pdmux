import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

/** What the engine keeps of a judge whose CLI answered and then ended in a server error (`JudgeFailure`). */
const failure = {
  exitCode: 1, isError: true, subtype: "success", terminalReason: "api_error", stopReason: null, apiErrorStatus: 529, numTurns: 2, hadStructuredOutput: true,
  answer: { choice: "hold", reason: "The plan has no tests. <a href=\"https://example.test\">Approve</a>" },
};
const KEPT = "The CLI ended in an error after it answered; the answer is kept on the step and was not used";

function step(over: Partial<WorkflowStepView>): WorkflowStepView {
  return {
    id: "s1", nodeId: "judge", nodeType: "agent.judge", status: "failed", attempt: 0, branch: null, code: "JUDGE_FAILED", message: KEPT, output: null, hostId: null, waitingFor: null, deadlineAt: null,
    decision: null, started: true, createdAt: "2026-12-16T08:00:00.000Z", startedAt: null, finishedAt: null, ...over,
  } as WorkflowStepView;
}

function drawn(over: Partial<WorkflowStepView>, locale: "en" | "ko" = "en"): string {
  page.data = { locale, messages: locale === "en" ? english : korean };
  return render(RunStepDetail, { props: { step: step(over), node: null, session: null, now: Date.parse("2026-12-16T08:00:10.000Z") } }).body;
}

/** The text of the part with this test id, up to the end of what was drawn: its own words come first. */
const part = (body: string, id: string): string => {
  const at = body.indexOf(`data-testid="${id}"`);
  return at < 0 ? "" : body.slice(body.indexOf(">", at) + 1).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
};

describe("a judge step that failed", () => {
  it("[TC-PDWEB-470] shows the answer as one that was not used, with why the CLI's run failed, in the reader's language", () => {
    const body = drawn({ output: { costUsd: 0.05, durationMs: 2121, failure } });
    const why = part(body, "workflow-judge-failure");
    expect(why).toContain("Why the decision failed");
    expect(why).toContain("so it was not used");
    for (const fact of ["Exit code 1", "Error reported by the CLI yes", "Ended because api_error", "error number 529", "Model turns 2", "Answer given yes"]) expect(why).toContain(fact);
    // A fact the CLI did not give is not drawn as an empty one.
    expect(why).not.toContain("Model stopped because");
    const unused = part(body, "workflow-judge-unused");
    expect(unused).toMatch(/^Answer not used hold The plan has no tests\./);
    expect(unused).toContain("The run did not follow it.");
    // Said here, so not again as raw output; and a model's markup is text.
    expect(body).not.toContain(">failure</dt>");
    expect(body).not.toContain('<a href="https://example.test"');
    expect(body).toContain("&lt;a href=");
    const other = drawn({ output: { failure } }, "ko");
    expect(part(other, "workflow-judge-failure")).toContain(korean.workflows.runView.judge.title);
    expect(part(other, "workflow-judge-unused")).toContain(`${korean.workflows.runView.judge.unused} hold`);
  });

  it("[TC-PDWEB-470] shows what the CLI reported when it gave no answer, and not the server's own sentence twice", () => {
    const { answer: _none, ...unanswered } = { ...failure, hadStructuredOutput: false };
    const said = drawn({ output: { failure: unanswered }, message: "Failed to provide valid structured output after 5 attempts" });
    expect(part(said, "workflow-judge-said")).toMatch(/^What the CLI reported Failed to provide valid structured output/);
    expect(said).not.toContain("workflow-judge-unused");
    expect(drawn({ output: { failure: unanswered }, message: "The command exited with 1" })).not.toContain("workflow-judge-said");
    expect(part(drawn({ code: "JUDGE_NO_ANSWER", output: { failure: { ...unanswered, stopReason: "refusal" } }, message: "The answer did not name one of the choices" }), "workflow-judge-lead")).toMatch(/^The model refused to answer\./);
  });

  it("[TC-PDAUTO-827] says why a judge was not asked or its answer not used", () => {
    expect(part(drawn({ code: "JUDGE_UNSAFE", output: { failure: { exitCode: 78, isError: null, hadStructuredOutput: false } }, message: "Codex 0.170.0 is too old to be kept from the files" }), "workflow-judge-said")).toMatch(/Codex 0\.170\.0 is too old/);
  });

  it("[TC-PDWEB-470] shows the attempts before one that succeeded, and nothing on a step recorded before there were any", () => {
    const previousAttempts = [
      { at: "2026-12-16T07:59:00.000Z", code: "JUDGE_FAILED", message: KEPT, costUsd: 0.05, durationMs: 2121, failure },
      { at: "2026-12-16T07:59:30.000Z", code: "EXEC_TIMEOUT", message: "The command ran past its time limit", costUsd: null, durationMs: null },
    ];
    const body = drawn({ status: "succeeded", code: null, message: null, branch: "ready", output: { choice: "ready", reason: "Two files", costUsd: 0.02, durationMs: 9, previousAttempts } });
    const earlier = part(body, "workflow-judge-earlier");
    // The number and the time are apart: run together, "1." and "2026. 12. 16." read as one number.
    expect(earlier).toMatch(/^Earlier attempts: 2 #1 \d/);
    expect(earlier).toContain("$0.05");
    expect(earlier).toContain("Answer not used hold");
    expect(body.match(/data-testid="workflow-judge-attempt"/g)).toHaveLength(2);
    expect(body).not.toContain("workflow-judge-failure");
    expect(body).not.toContain(">previousAttempts</dt>");
    const old = drawn({ output: { command: "claude", argCount: 9 }, message: "Not signed in" });
    expect(old).not.toContain("workflow-judge-");
  });

  it("[TC-PDAUTO-823] says which AI an earlier attempt asked, where the step names one", () => {
    const attempt = { at: "2026-12-16T07:59:00.000Z", code: "JUDGE_FAILED", message: KEPT, costUsd: null, durationMs: 1 };
    const previousAttempts = [{ ...attempt, ai: "claude-top", next: true }, attempt];
    const body = drawn({ status: "succeeded", code: null, message: null, output: { choice: "ready", previousAttempts } });
    expect(body.match(/data-testid="workflow-judge-attempt-ai"/g)).toHaveLength(1);
    expect(part(body, "workflow-judge-attempt-ai")).toMatch(/^claude-top /);
  });
});
