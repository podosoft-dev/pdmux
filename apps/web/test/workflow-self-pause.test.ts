import type { WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { pauseAtEnd, pauseNote, withPauseEnd } from "../src/lib/workflows/self-pause";

const AT = "2026-12-16T01:02:03.000Z";
const off = (reason: string | null, heldRuns = 0) => ({ enabled: false, paused: { at: AT, runId: "run 1", reason }, heldRuns });

describe("a workflow that paused itself", () => {
  it("[TC-PDWEB-438] says why, which run did it and how many runs wait, in both languages", () => {
    expect(pauseNote(off("Ship it: exit code 1", 3), english.workflows)).toEqual({
      paused: { at: AT, reason: "Ship it: exit code 1", runHref: "/workflows/runs/run%201" }, held: "3 runs are waiting. They go on when the workflow is turned on.",
    });
    expect(pauseNote(off(null, 3), korean.workflows)).toMatchObject({ paused: { reason: korean.workflows.selfPause.noReason }, held: korean.workflows.selfPause.held.replace("{count}", "3") });
    // A person switched it off: what waits is still said. On, or with nothing to say, nothing is.
    expect(pauseNote({ enabled: false, paused: null, heldRuns: 2 }, english.workflows)).toMatchObject({ paused: null, held: expect.stringContaining("2") });
    expect(pauseNote({ enabled: false, paused: null, heldRuns: 0 }, english.workflows)).toBeNull();
    expect(pauseNote({ enabled: false }, english.workflows)).toBeNull();
    expect(pauseNote({ ...off("x", 2), enabled: true }, english.workflows)).toBeNull();
  });

  it("[TC-PDFLOW-947] shows what hides or turns the text as its code, and markup as it was written", () => {
    const shown = pauseNote(off("a\u202eb\u0007c\u200bd\r\n**bold** <img src=x onerror=alert(1)>"), english.workflows)?.paused?.reason;
    expect(shown).toBe("a[U+202E]b[U+0007]c[U+200B]d\n**bold** <img src=x onerror=alert(1)>");
  });

  it("[TC-PDWEB-438] keeps the chosen ends in one order, and none as no setting", () => {
    expect(withPauseEnd(undefined, "succeeded", true)).toEqual(["succeeded"]);
    expect(withPauseEnd(["succeeded"], "failed", true)).toEqual(["failed", "succeeded"]);
    expect(withPauseEnd(["failed", "succeeded"], "failed", false)).toEqual(["succeeded"]);
    expect(withPauseEnd(["failed"], "failed", false)).toBeUndefined();
  });

  it("[TC-PDWEB-439] a trace and a dry run say beside an end that pauses the workflow that it does", () => {
    const definition = { pauseOn: ["failed", "handed-over"] } as Pick<WorkflowDefinition, "pauseOn">;
    expect(pauseAtEnd(definition, "failed", english.workflows)).toBe(english.workflows.selfPause.atEnd);
    expect(pauseAtEnd(definition, "handed-over", korean.workflows)).toBe(korean.workflows.selfPause.atEnd);
    expect(pauseAtEnd(definition, "failed", english.workflows, true)).toBe(english.workflows.selfPause.dryEnd);
    for (const end of ["succeeded", "visit-cap", "running"]) expect(pauseAtEnd(definition, end, english.workflows), end).toBeNull();
    expect(pauseAtEnd({}, "failed", english.workflows)).toBeNull();
    expect(pauseAtEnd(null, "failed", english.workflows)).toBeNull();
  });
});
