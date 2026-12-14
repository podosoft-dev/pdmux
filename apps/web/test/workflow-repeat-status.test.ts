import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { statusKind, stepShownStatus } from "../src/lib/workflows/run-model";
import { statusIcon } from "../src/lib/workflows/status-icons";

describe("[TC-PDFLOW-312] a repeat group that ran out of passes says so, in the branch's own word", () => {
  it("shows the out-of-passes state, not a success, for the group that left by that branch", () => {
    expect(stepShownStatus("succeeded", "repeat", "exhausted")).toBe("out-of-passes");
    // Leaving by `done`, a plain step and a group still running keep their own state.
    expect(stepShownStatus("succeeded", "repeat", "done")).toBe("succeeded");
    expect(stepShownStatus("succeeded", "notify", "exhausted")).toBe("succeeded");
    expect(stepShownStatus("running", "repeat", "exhausted")).toBe("running");
    expect(stepShownStatus("succeeded", "repeat")).toBe("succeeded");
  });

  it("uses the word the catalogue already has for that branch, in both languages, in a neutral tone", () => {
    for (const catalogue of [english, korean]) {
      expect(catalogue.workflows.stepStatus["out-of-passes"], "one state, one word").toBe(catalogue.workflows.conditions.exhausted);
    }
    // The run's own state is what calls the person; this chip is neither the success nor a warning.
    expect(statusKind("out-of-passes")).toBe("idle");
    expect(statusIcon("out-of-passes")).not.toBe(statusIcon("succeeded"));
  });
});
