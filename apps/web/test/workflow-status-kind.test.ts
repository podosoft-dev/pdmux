import { describe, expect, it } from "vitest";
import { stepKind, statusKind, waitsByItself } from "../src/lib/workflows/run-model";
import type { WorkflowStepView } from "../src/lib/workflows/types";

// A success was a grey badge, the same as a cancelled run (2026-12 review): runs and steps now
// wear the shared status chips, and a failure is findable by its colour.
describe("statusKind", () => {
  it.each([
    ["succeeded", "success"],
    ["failed", "danger"],
    ["needs-attention", "danger"],
    ["pending", "warning"],
    ["waiting", "warning"],
    ["paused", "warning"],
    ["running", "info"],
    ["queued", "info"],
    ["cancelled", "idle"],
    ["skipped", "idle"],
    [undefined, "idle"],
  ] as const)("%s is %s", (status, kind) => {
    expect(statusKind(status)).toBe(kind);
  });
});

describe("[TC-PDWEB-526] the colour of a step that waits", () => {
  const step = (over: Partial<WorkflowStepView>) => ({ status: "waiting" as const, nodeType: "agent.wait", output: null, waitingFor: null, ...over });
  const kind = (over: Partial<WorkflowStepView>) => stepKind("waiting", waitsByItself(step(over)));

  it("[TC-PDWEB-526] is that of work under way where what it waits for comes by itself, whatever the step's type", () => {
    for (const waitingFor of ["time", "pick", "slot", "session", "dispatch", "exec", "http", "job", "group"]) expect(kind({ waitingFor }), waitingFor).toBe("info");
    expect(kind({ nodeType: "approval", waitingFor: "time" })).toBe("info");
    expect(kind({ status: "queued", nodeType: "host.exec", pending: { since: "", until: "", calls: 1, lastAt: null, nextAt: "2026-12-18T09:12:30.000Z" } })).toBe("info");
  });

  it("[TC-PDWEB-526] calls a person for a person's answer, and where nothing says what it waits for", () => {
    expect(kind({ nodeType: "delay", waitingFor: "approval" })).toBe("warning");
    expect(kind({ waitingFor: "session", output: { desk: { held: { why: "person", since: 1 } } } })).toBe("warning");
    expect(kind({})).toBe("warning");
    expect(waitsByItself(undefined)).toBe(false);
    // Any other state keeps its own colour.
    expect(stepKind("failed", true)).toBe("danger");
  });
});
