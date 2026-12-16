import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { continueFailureWords, typedInRefusal } from "../src/lib/workflows/continue-failure";

const RUN = "0f4c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d";

/** The refusal as the API answers it (`subjectFree` in the engine, the envelope's `details`). */
function held(details: unknown): ApiError {
  return new ApiError("CONTINUE_SUBJECT_HELD", "Another run is working on acme/app#1; continue once it has ended", 409, details);
}

describe("[TC-PDWEB-378] a continue refused because another run holds the issue", () => {
  it("names the issue and the run that holds it, in both languages", () => {
    expect(continueFailureWords(held({ subject: "acme/app#1", runId: RUN }), english.workflows)).toEqual({
      text: "Another run is working on acme/app#1. Continue once it has ended.",
      runId: RUN,
    });
    const ko = continueFailureWords(held({ subject: "acme/app#1", runId: RUN }), korean.workflows);
    expect(ko.text).toContain("acme/app#1");
    expect(ko.text).not.toBe(korean.workflows.errors.generic);
    expect(ko.runId).toBe(RUN);
  });

  it("without details still says what holds it, and links nowhere it cannot trust", () => {
    expect(continueFailureWords(held(undefined), english.workflows)).toEqual({ text: english.workflows.errors.CONTINUE_SUBJECT_HELD, runId: null });
    expect(continueFailureWords(held({ subject: "acme/app#1", runId: "../../admin" }), english.workflows).runId).toBeNull();
  });

  it("draws the issue key as bounded text: no control or direction character, cut on a whole emoji", () => {
    const words = continueFailureWords(held({ subject: `acme\u202e/app#1\u0000${"x".repeat(109)}😀tail`, runId: RUN }), english.workflows);
    expect(words.text).not.toMatch(/[\u0000\u202e]/u);
    expect(words.text).toContain(`acme/app#1${"x".repeat(109)}😀…`);
    expect(words.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/u);
  });

  it("any other refusal keeps the shared words", () => {
    expect(continueFailureWords(new ApiError("CONTINUE_NOT_READY", "x", 409), english.workflows)).toEqual({ text: english.workflows.errors.CONTINUE_NOT_READY, runId: null });
  });
});

describe("[TC-PDAUTO-241] a continue refused because a person typed", () => {
  it("reads the sessions and times the refusal names, and nothing from another refusal or a broken one", () => {
    const typed = { nodeId: "pick", typedAt: "2026-12-16T00:04:05.000Z", sessionKey: "$1" };
    expect(typedInRefusal(new ApiError("LEASE_INTERVENED", "x", 409, { nodeId: "pick", typed: [typed, null, { nodeId: 3 }] }))).toEqual([typed]);
    for (const cause of [new ApiError("LEASE_INTERVENED", "x", 409), new ApiError("LEASE_INTERVENED", "x", 409, { typed: "all" }), new ApiError("SESSION_TAKEN", "x", 409, { typed: [typed] }), new Error("offline")]) {
      expect(typedInRefusal(cause)).toEqual([]);
    }
  });
});
