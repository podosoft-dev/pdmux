import { describe, expect, it } from "vitest";
import { FLEET_SETTING_FALLBACK, draftFrom, reviewDraft, savedNumber } from "../src/lib/dashboard/fleet-settings";

describe("[TC-PDAUTO-741] the limit of one person's runs, as the settings form reads and sends it", () => {
  it("reads as 5 from a server older than the setting, and sends nothing for it", () => {
    const { workflowRunsPerOwner: _limit, ...older } = FLEET_SETTING_FALLBACK;
    expect([savedNumber(older, "workflowRunsPerOwner"), draftFrom(older).workflowRunsPerOwner]).toEqual([5, "5"]);
    expect(reviewDraft(older, draftFrom(older))).toEqual({ errors: {}, patch: {} });
  });

  it("sends a limit of 1 to 50 and refuses any other", () => {
    const review = (typed: string) => reviewDraft(FLEET_SETTING_FALLBACK, { ...draftFrom(FLEET_SETTING_FALLBACK), workflowRunsPerOwner: typed });
    for (const typed of ["1", "50"]) expect(review(typed)).toEqual({ errors: {}, patch: { workflowRunsPerOwner: Number(typed) } });
    for (const typed of ["0", "51"]) expect(review(typed)).toEqual({ errors: { workflowRunsPerOwner: "range" }, patch: {} });
  });
});
