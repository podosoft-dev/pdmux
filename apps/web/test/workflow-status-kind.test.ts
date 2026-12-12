import { describe, expect, it } from "vitest";
import { statusKind } from "../src/lib/workflows/run-model";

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
