import { WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowNodes } from "../src/lib/workflows/canvas-model";
import { indexIssues } from "../src/lib/workflows/graph";
import { timelineEvents } from "../src/lib/workflows/run-changes";
import { continueOffer, continueRefusalText, continueSummary } from "../src/lib/workflows/run-continue";
import { approvalShown, type RunSession } from "../src/lib/workflows/run-model";
import type { WorkflowStepView } from "../src/lib/workflows/types";
import { workflowError } from "../src/lib/workflows/wording";
import { ApiError } from "@podosoft/podokit-api-client";
import { fmt } from "../src/lib/i18n/index";

const at = { x: 0, y: 0 };

/** Pick a shell, build, test what was built, ask the CLI to fix it. */
const definition: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "Build",
  inputs: [{ key: "issue", label: "Issue", type: "text", required: true }],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
    { id: "build", type: "host.exec", name: "Build it", config: { command: "make" }, position: at },
    { id: "tests", type: "host.exec", name: "Run the tests", config: { command: "check", args: ["{{ nodes.build.output.stdout }}"] }, position: at },
    { id: "ask", type: "agent.prompt", name: "Ask for a fix", config: { text: "Fix {{ inputs.issue }}" }, position: at },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "build", when: "success" },
    { id: "e3", from: "build", to: "tests", when: "success" },
    { id: "e4", from: "tests", to: "ask", when: "success" },
  ],
};

function step(nodeId: string, nodeType: string, status: WorkflowStepView["status"], output: Record<string, unknown> | null = null): WorkflowStepView {
  return {
    id: `s-${nodeId}`, nodeId, nodeType, status, attempt: 1, branch: null, code: null, message: null, output, hostId: null, waitingFor: null, deadlineAt: null,
    decision: null, started: true, createdAt: "2026-12-14T00:00:00.000Z", startedAt: null, finishedAt: null,
  };
}

const pick = step("pick", "session.pick", "succeeded", { hostId: "h1", hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "w1", leaseId: "l1" });
const session: RunSession = { hostId: "h1", hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "w1" };
const failedRun = {
  status: "failed" as const,
  inputs: { issue: "the sort" },
  steps: [step("start", "trigger.manual", "succeeded"), pick, step("build", "host.exec", "succeeded", { stdout: "v1" }), step("tests", "host.exec", "failed")],
};
const titleOf = (nodeId: string): string => definition.nodes.find((node) => node.id === nodeId)?.name ?? nodeId;

describe("[TC-PDWEB-143] the run view offers to continue an ended run only where the API would", () => {
  it("offers the failed step with what is carried and what runs again, and nothing on an open run or the trigger", () => {
    expect(continueOffer(failedRun, definition, "tests")).toMatchObject({ ok: true, carried: ["pick", "build"], runs: ["tests", "ask"], confirm: false });
    expect(continueOffer({ ...failedRun, status: "running" }, definition, "tests"), "an open run offered a continue").toBeNull();
    expect(continueOffer(failedRun, definition, "start")).toBeNull();
    expect(continueOffer(failedRun, definition, "nope")).toBeNull();
    expect(continueOffer(failedRun, null, "tests")).toBeNull();
  });

  it("says why not in a sentence, naming the step that did not finish", () => {
    const plan = continueOffer(failedRun, definition, "ask");
    expect(plan).toMatchObject({ ok: false, code: "NODE_NOT_READY" });
    expect(continueRefusalText(plan, titleOf, english.workflows)).toBe("Cannot continue from here: Run the tests did not finish in this run.");
    // The reader's language, every placeholder filled: the catalog's sentence with the step's name.
    expect(continueRefusalText(plan, titleOf, korean.workflows)).toBe(fmt(korean.workflows.runView.continueNotReady, { steps: "Run the tests" }));
    expect(continueRefusalText(plan, titleOf, korean.workflows)).not.toMatch(/[{}]/);
    expect(continueRefusalText(continueOffer(failedRun, definition, "tests"), titleOf, english.workflows)).toBeNull();
  });

  it("names the session a typing step types into, and lists a few steps then how many more", () => {
    const done = { ...failedRun, steps: [...failedRun.steps.slice(0, 3), step("tests", "host.exec", "succeeded"), step("ask", "agent.prompt", "cancelled")] };
    const plan = continueOffer(done, definition, "ask");
    if (!plan?.ok) throw new Error("expected a plan");
    expect(plan.confirm).toBe(true);
    expect(continueSummary(plan, titleOf, session, english.workflows)).toEqual({
      carried: "Carried over and not run again (3): pick, Build it, Run the tests.",
      runs: "Runs again (1): Ask for a fix.",
      session: "This step types into w1 on build-1. A person may be using it.",
      cleanup: null,
    });
    const many = { ...plan, carried: ["a", "b", "c", "d", "e"] };
    expect(continueSummary(many, (id) => id, null, english.workflows)).toEqual({
      carried: "Carried over and not run again (5): a, b, c and 2 more.",
      runs: "Runs again (1): ask.",
      session: null,
      cleanup: null,
    });
    const korean5 = continueSummary(many, (id) => id, null, korean.workflows);
    expect(korean5.carried).toBe(fmt(korean.workflows.runView.continueCarried, { count: 5, steps: fmt(korean.workflows.runView.continueMore, { steps: "a, b, c", count: 2 }) }));
    expect(`${korean5.carried}${korean5.runs}`).not.toMatch(/[{}]/);
  });

  it("says the API's refusals in words, in both languages", () => {
    for (const code of ["RUN_NOT_FINISHED", "CONTINUE_NOT_READY", "CONTINUE_BRANCH_OPEN", "CONTINUE_REFERENCE_UNRESOLVED", "CONTINUE_CONFIRM_REQUIRED", "LEASE_INTERVENED", "SESSION_TAKEN"]) {
      const cause = new ApiError(code, "refused", 409);
      expect(workflowError(cause, english.workflows), code).not.toBe(english.workflows.errors.generic);
      expect(workflowError(cause, korean.workflows), code).not.toBe(korean.workflows.errors.generic);
    }
  });
});

describe("[TC-PDWEB-144] a continued run says where it came from and draws what it carried as carried", () => {
  it("draws a carried node with one word in place of its time", () => {
    const nodes = toFlowNodes(definition, indexIssues([]), english.workflows, [], new Map([
      ["build", { status: "succeeded", elapsed: "4s", carried: true }],
      ["tests", { status: "running", elapsed: "2s" }],
    ]));
    expect(nodes.find((node) => node.id === "build")?.data).toMatchObject({ status: "succeeded", carried: true });
    expect(nodes.find((node) => node.id === "tests")?.data.carried).toBeUndefined();
    // One word in each language, not a sentence.
    expect(english.workflows.runView.carried).toBe("Carried");
    expect(korean.workflows.runView.carried.trim().split(/\s+/)).toHaveLength(1);
  });

  it("names the trigger and the start approval of a continued run in the reader's language", () => {
    expect(english.workflows.runs.byTrigger.continue).toBe("Continued");
    expect(korean.workflows.runs.byTrigger.continue).toBeTruthy();
    const start = {
      kind: "start" as const,
      title: "Start Build?",
      message: "A person wants to continue an earlier run of this workflow.",
      trigger: "continue",
      workflowName: "Build",
      options: [{ id: "approve", label: "Start" }, { id: "reject", label: "Do not start" }],
    };
    // In Korean, the catalog's words for it rather than the engine's English.
    expect(approvalShown(start, "ko", korean.workflows.approval).message).toBe(korean.workflows.approval.startBy.continue);
  });
});

describe("[TC-PDWEB-144] the timeline of a continued run reads in path order", () => {
  it("lists the trigger first, then what was carried, then what this run did", () => {
    const carried = { ...step("pick", "session.pick", "succeeded"), carriedFromRunId: "old", createdAt: "2026-12-14T00:00:01.000Z" };
    const carriedBuild = { ...step("build", "host.exec", "succeeded"), carriedFromRunId: "old", createdAt: "2026-12-14T00:00:01.000Z" };
    // The carried steps are made with the run, so they come before its trigger.
    const steps = [carried, carriedBuild, { ...step("start", "trigger.manual", "succeeded"), createdAt: "2026-12-14T00:00:02.000Z" }, { ...step("tests", "host.exec", "failed"), createdAt: "2026-12-14T00:00:03.000Z" }];
    expect(timelineEvents(steps, []).entries.map((entry) => (entry.kind === "step" ? entry.step.nodeId : "change"))).toEqual(["start", "pick", "build", "tests"]);
  });

  it("leaves a run that carried nothing as it was", () => {
    const steps = [step("start", "trigger.manual", "succeeded"), step("pick", "session.pick", "succeeded")];
    expect(timelineEvents(steps, []).entries.map((entry) => (entry.kind === "step" ? entry.step.nodeId : "change"))).toEqual(["start", "pick"]);
  });
});
