import type { WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import type { WorkflowDetail } from "../src/lib/workflows/types";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { followSwitch, heldRunNote, pauseAtEnd, pauseNote, withPauseEnd, withSwitch } from "../src/lib/workflows/self-pause";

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

  it("[TC-PDWEB-475] a run that waits because its workflow is off says so and leads to the switch, in both languages", () => {
    const run = { status: "queued", held: true, workflowId: "flow 1" } as const;
    expect(heldRunNote(run, english.workflows)).toEqual({ text: "This run waits because its workflow is turned off. It starts when the workflow is turned on again.", href: "/workflows/flow%201" });
    expect(heldRunNote(run, korean.workflows)?.text).toBe(korean.workflows.selfPause.runHeld);
    // One that waits for its turn, an older API's, and one that started say nothing of it.
    expect(heldRunNote({ ...run, held: false }, english.workflows)).toBeNull();
    expect(heldRunNote({ status: "queued", workflowId: "flow 1" }, english.workflows)).toBeNull();
    expect(heldRunNote({ ...run, status: "running" }, english.workflows)).toBeNull();
  });

  it("[TC-PDWEB-438] [TC-PDWEB-481] an open page follows the switch and keeps what is being edited", async () => {
    const detail = { id: "a", name: "Mine", currentVersion: 3, enabled: true, enabledAt: AT, paused: null, heldRuns: 0 } as unknown as WorkflowDetail;
    const paused = { at: AT, runId: "r", reason: "x" };
    expect(withSwitch(detail, { ...detail, name: "Theirs", currentVersion: 4, enabled: false, enabledAt: null, paused, heldRuns: 2 })).toEqual({ ...detail, enabled: false, enabledAt: null, paused, heldRuns: 2 });

    const shown: string[] = [];
    const out: Array<(value: string) => void> = [];
    let id = "a";
    const read = (asked: string) => new Promise<WorkflowDetail>((done) => out.push((reason) => done({ ...detail, id: asked, enabled: false, paused: { ...paused, reason } })));
    const follow = followSwitch({ id: () => id, read, show: (now) => shown.push(`${now.id} ${now.paused?.reason}`) });
    const answer = async (reason: string) => { out.shift()!(reason); await new Promise((next) => setTimeout(next)); };
    // Two changes during one read are one more read after it.
    void follow.changed(); void follow.changed(); void follow.changed();
    expect(out).toHaveLength(1);
    await answer("first");
    expect(out).toHaveLength(1);
    await answer("second");
    expect([out.length, shown]).toEqual([0, ["a first", "a second"]]);
    // This page's own switch is newer than a read that was out when it was pressed.
    void follow.changed(); follow.pressed(); await answer("old");
    // So is another workflow's page.
    void follow.changed(); id = "b"; await answer("elsewhere");
    expect(shown).toHaveLength(2);
  });

  it("a read that fails is followed by the next one", async () => {
    let tries = 0;
    const shown: boolean[] = [];
    const follow = followSwitch({ id: () => "a", read: () => (++tries === 1 ? Promise.reject(new Error("offline")) : Promise.resolve({ id: "a", enabled: false } as WorkflowDetail)), show: (now) => shown.push(now.enabled) });
    await follow.changed();
    await follow.changed();
    expect(shown).toEqual([false]);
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
