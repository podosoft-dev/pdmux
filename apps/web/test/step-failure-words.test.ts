/**
 * A step that a condition failed says, in the reader's language, which value was not a number
 * (src/lib/workflows/error-words.ts `failureWords`, the message of `compareCondition` in @pdmux/core).
 */
import { compareCondition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { failureWords } from "../src/lib/workflows/error-words";

const failed = (left: string, right: string): { code: string; message: string } => {
  const result = compareCondition(left, "gt", right);
  if (result.ok) throw new Error("expected a failure");
  return { code: result.code, message: result.message };
};

describe("[TC-PDWEB-381] a condition that compared a value that is not a number says which value, in both languages", () => {
  it("names the value on the step and on the run (whose message starts with the step's name)", () => {
    const step = failed("ten", "9");
    expect(failureWords(step, "n", {}, en.workflows.runView.codes).text).toBe("The condition compares numbers, and “⁨ten⁩” is not a number.");
    expect(failureWords(step, "n", {}, ko.workflows.runView.codes).text).toBe(ko.workflows.runView.codes.NOT_A_NUMBER.replace("{value}", "\u2068ten\u2069"));
    // The right side when only it is not a number; the code stays after it for the authors who branch on it.
    const run = { code: "NOT_A_NUMBER", message: `bad: ${failed("3", "many").message}` };
    expect(failureWords(run, "n", {}, ko.workflows.runView.codes)).toEqual({ text: ko.workflows.runView.codes.NOT_A_NUMBER.replace("{value}", "\u2068many\u2069"), detail: "NOT_A_NUMBER" });
  });

  it("cuts a long value by code point, never inside an emoji, and says the sentence without it when the message names none", () => {
    const long = `${"a".repeat(79)}😀${"b".repeat(20)}`;
    const { text } = failureWords(failed(long, "1"), "n", {}, en.workflows.runView.codes);
    expect(text).toContain(`${"a".repeat(79)}😀`);
    expect(text).not.toContain("😀b");
    expect(failureWords({ code: "NOT_A_NUMBER", message: "gt and lt compare numbers" }, "n", {}, ko.workflows.runView.codes).text).toBe(ko.workflows.runView.codes.NOT_A_NUMBER_UNNAMED);
  });
});
