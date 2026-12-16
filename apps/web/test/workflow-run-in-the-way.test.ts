import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { runInTheWay } from "../src/lib/workflows/run-in-the-way";
import { workflowError } from "../src/lib/workflows/wording";

const RUN = "0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d";

function refused(code: string, details: unknown): ApiError {
  return new ApiError(code, "refused", 409, details);
}

describe("[TC-PDAUTO-137] a retry refused because the workflow is at its limit", () => {
  it("is a sentence in both languages and links to the run in the way", () => {
    const cause = refused("RUN_LIMIT_REACHED", { maxRuns: 1, runs: [{ runId: RUN, status: "running" }] });
    expect(workflowError(cause, english.workflows)).toContain("as many open runs as it may have");
    expect(workflowError(cause, korean.workflows)).toBe(korean.workflows.errors.RUN_LIMIT_REACHED);
    expect(runInTheWay(cause)).toBe(RUN);
  });

  it("links nowhere it cannot trust, and not for another refusal", () => {
    expect(runInTheWay(refused("RUN_LIMIT_REACHED", { runs: [{ runId: "../../admin" }] }))).toBeNull();
    expect(runInTheWay(refused("RUN_LIMIT_REACHED", undefined))).toBeNull();
    expect(runInTheWay(refused("SESSION_TAKEN", { runs: [{ runId: RUN }] }))).toBeNull();
  });
});
