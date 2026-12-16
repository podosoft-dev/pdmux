import type { TraceResult, WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { endSentence, noteSentence, refusedInputs, traceRequestFrom, unfilledSentence } from "../src/lib/workflows/trace-view";

const copies = { en: english.workflows, ko: korean.workflows } as const;

describe("[TC-PDWEB-420] the trace panel's pattern switch and what it says of inputs", () => {
  it("[TC-PDWEB-420] has words of its own in both languages", () => {
    for (const key of ["patternsLabel", "patternsHint", "inputsHint", "inputsRefused", "inputUnknown"] as const) {
      expect(copies.en.trace[key], key).not.toBe("");
      expect(copies.ko.trace[key], key).toMatch(/\p{Script=Hangul}/u);
    }
    const end = (code: string): Pick<TraceResult, "end" | "visits"> => ({ visits: [], end: { kind: "cannot-tell", nodeId: "look", code, message: "English for a tool" } });
    for (const copy of Object.values(copies)) {
      const said = ["ANSWER_NEEDED", "PATTERN_NOT_RUN", "PATTERN_TIMEOUT", "PATTERN_BUSY"].map((code) => endSentence(end(code), copy));
      expect(new Set(said).size).toBe(4);
      for (const sentence of said) expect(sentence).toContain("look");
      expect(noteSentence({ code: "INPUTS_FROM_TRIGGER", nodeId: "start" }, copy)).not.toBe("");
      // An input that is missing for certain is settled in the inputs; one that was not given is said as before.
      const missing = { code: "TEMPLATE_MISSING" as const, expression: "{{ inputs.key }}" };
      expect(unfilledSentence({ ...missing, fails: true }, copy)).toBe(copy.trace.unfilledWhy.INPUT_MISSING);
      expect(unfilledSentence({ ...missing, fails: false }, copy)).toBe(copy.trace.unfilledWhy.TEMPLATE_MISSING);
    }
  });

  it("[TC-PDWEB-420] sends the switch only when it is on", () => {
    const parts = { definition: {} as WorkflowDefinition, runId: "none", rows: [], triggerText: "", inputsText: "{}" };
    expect(traceRequestFrom({ ...parts, patterns: true })).toMatchObject({ ok: true, request: { evaluatePatterns: true, inputs: {} } });
    const off = traceRequestFrom({ ...parts, patterns: false });
    expect(off.ok && "evaluatePatterns" in off.request).toBe(false);
  });

  it("[TC-PDWEB-420] names the inputs a run would not start with, and leaves every other refusal to the general words", () => {
    const refusal = (issues: unknown): ApiError => new ApiError("WORKFLOW_INVALID", "x", 400, { issues });
    const said = refusedInputs(refusal([{ path: "inputs.nope", code: "UNKNOWN_FIELD" }, { path: "inputs.key", code: "FIELD_REQUIRED" }]), copies.en);
    expect(said).toContain(`nope: ${copies.en.trace.inputUnknown}`);
    expect(said).toContain(`key: ${copies.en.issues.FIELD_REQUIRED}`);
    expect(refusedInputs(refusal([{ path: "nodes[1].config.right", code: "FIELD_REQUIRED" }]), copies.en)).toBeNull();
    expect(refusedInputs(new ApiError("WORKFLOW_NOT_FOUND", "x", 404), copies.en)).toBeNull();
  });
});
