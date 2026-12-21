import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { continueFailureWords } from "../src/lib/workflows/continue-failure";
import { workflowErrorWords } from "../src/lib/workflows/wording";

/** The refusal as the API answers a retry, a skip or a continue whose session it could not take again. */
const taken = (details?: unknown): ApiError => new ApiError("SESSION_TAKEN", "English from the server", 409, details);

describe("[TC-PDWEB-555] a run whose AI account another run uses", () => {
  it.each([["en", english.workflows], ["ko", korean.workflows]] as const)("says that the account is in use and what to do, for a retry, a skip and a continue, %s", (_lang, copy) => {
    const cause = taken({ revision: 4, nodeId: "pick", reason: "ACCOUNT_BUSY" });
    expect(workflowErrorWords(cause, copy)).toEqual({ text: copy.errors.SESSION_TAKEN_ACCOUNT_BUSY, detail: null });
    expect(continueFailureWords(cause, copy)).toEqual({ text: copy.errors.SESSION_TAKEN_ACCOUNT_BUSY, runId: null });
    expect(copy.errors.SESSION_TAKEN_ACCOUNT_BUSY).not.toBe(copy.errors.SESSION_TAKEN);
  });

  it("keeps its words for every other cause, and for one it does not know", () => {
    for (const details of [undefined, null, "ACCOUNT_BUSY", {}, { reason: "SESSION_GONE" }, { reason: "SESSION_LEASED" }, { reason: ["ACCOUNT_BUSY"] }]) {
      expect(workflowErrorWords(taken(details), english.workflows).text).toBe(english.workflows.errors.SESSION_TAKEN);
    }
    expect(workflowErrorWords(new ApiError("GROUP_BUSY", "x", 409, { reason: "ACCOUNT_BUSY" }), english.workflows).text).toBe(english.workflows.errors.GROUP_BUSY);
  });
});
