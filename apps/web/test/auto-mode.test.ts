import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { permissionHint } from "../src/lib/workflows/node-form";
import { acceptedText } from "../src/lib/workflows/run-model";

describe("[TC-PDWEB-374] auto mode in the start step and on the run page", () => {
  it("names auto and says what it does under the permission select, in both languages", () => {
    for (const messages of [english, korean]) {
      const copy = messages.workflows;
      expect(permissionHint("auto", { label: "Claude Code", permissions: ["acceptEdits", "auto"] }, copy)).toBe(copy.sheet.permissionAuto);
      expect(permissionHint("default", { label: "Claude Code", permissions: ["acceptEdits", "auto"] }, copy)).toBe(copy.sheet.permissionLimits);
      expect(copy.values.permissionMode.auto).toContain("(auto)");
    }
  });

  it("says in one sentence when the CLI did not come up in auto, and nothing when it did", () => {
    const text = (output: Record<string, unknown>) => acceptedText(output, english.workflows.runView, "Allow bypass").map((sentence) => `${sentence.before}${sentence.folder ?? ""}${sentence.after}`);
    expect(text({ autoModeOff: true })).toEqual([english.workflows.runView.autoModeOff]);
    expect(text({ permissionModeShown: "auto" })).toEqual([]);
  });

  it("says in one sentence, as a fact, when a start with no mode flag found the CLI in auto, in both languages", () => {
    for (const messages of [english, korean]) {
      const copy = messages.workflows.runView;
      const sentences = acceptedText({ permissionModeShown: "auto", autoModeByDefault: true }, copy, "Allow bypass").map((sentence) => `${sentence.before}${sentence.folder ?? ""}${sentence.after}`);
      expect(sentences).toEqual([copy.autoModeByDefault]);
    }
  });
});
