import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { OUTPUT_KEYS } from "../src/lib/workflows/engine-output-keys";
import { failureWords, stepSaid } from "../src/lib/workflows/error-words";
import { outputName, outputRows } from "../src/lib/workflows/step-output";
import { failureSentence, traceFieldLabel, visitInputs } from "../src/lib/workflows/trace-view";
import { runStatusLabel } from "../src/lib/workflows/wording";

vi.mock("$app/state", () => ({ page: { data: { locale: "ko", messages: korean } } }));

describe("[TC-PDWEB-581] workflow run labels", () => {
  const ko = korean.workflows;
  const en = english.workflows;

  it("labels each public output field without translating a custom key or its contents", () => {
    for (const [key, decision] of Object.entries(OUTPUT_KEYS)) {
      if (decision === "engine") continue;
      expect(outputName(key, en)).toBe(key);
      expect(outputName(key, ko)).not.toBe(key);
    }
    for (const key of ["my_value", "constructor", "__proto__"]) expect(outputName(key, ko)).toBe(key);
    expect(outputRows({ message: "running" })[0]?.text).toBe("running");
  });

  it("uses run states that step states do not have", () => {
    expect(runStatusLabel("paused", ko)).toBe(ko.status.paused);
    expect(runStatusLabel("pending", ko)).toBe(ko.status.pending);
  });

  it("names trace settings and translates only the fixed values", () => {
    expect(traceFieldLabel("notify", "message", ko)).toBe(ko.fields.message);
    expect(traceFieldLabel("notify", "targets", ko)).toBe(ko.trace.targets);
    expect(traceFieldLabel("approval", "facts.1", ko)).toBe(ko.typeFields.approval.facts + ".1");
    const settings = JSON.stringify({ by: "ai", rules: "Keep this text" });
    const inputs = visitInputs({ type: "agent.task", inputs: [
      { kind: "fixed", field: "questions", value: settings },
      { kind: "fixed", field: "waitBackground", value: "all" },
      { kind: "fixed", field: "questions", value: "an AI answers what the CLI asks" },
      { kind: "fixed", field: "waitBackground", value: "all" },
      { kind: "rendered", field: "text", value: "all" },
    ] }, ko);
    expect(inputs.map((input) => input.value)).toEqual([settings, ko.values.waitBackground.all, ko.trace.answersQuestions, "all"]);
    expect(visitInputs({ type: "session.pick", inputs: [{ kind: "fixed", field: "holdAccount", value: "true" }] }, ko)[0]?.value).toBe(ko.trace.yes);
  });

  it("says a known failure on the timeline even without its server message", () => {
    const { codes, cleanup } = ko.runView;
    expect(stepSaid({ code: "EXEC_BUSY", message: null }, cleanup.codes, codes)).toBe(codes.EXEC_BUSY);
    expect(failureSentence({ code: "EXEC_BUSY", source: "past-run" }, ko)).toBe(codes.EXEC_BUSY);
    expect(stepSaid({ code: "constructor", message: null }, cleanup.codes, codes)).toBeNull();
    const refusal = { code: "EXEC_INVALID", message: "The command does not fit what a host takes (args.0), so it was not sent" };
    expect(failureWords(refusal, "", cleanup.codes, codes).text).toBe(codes.EXEC_INVALID.replace("{setting}", "\u2068args.0\u2069"));
    expect(stepSaid({ ...refusal, message: null }, cleanup.codes, codes)).toBe(codes.EXEC_INVALID_UNNAMED);
  });
});
