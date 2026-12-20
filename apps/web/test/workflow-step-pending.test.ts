import type { WorkflowNode } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { fmt } from "../src/lib/i18n/index.js";
import type { Messages } from "../src/lib/i18n/messages";
import RunNow from "../src/lib/workflows/components/run-now.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { statusKind, stepShownStatus } from "../src/lib/workflows/run-model";
import { pendingParts, pendingShort, waitsToLookAgain } from "../src/lib/workflows/step-pending";
import type { WorkflowStepPending, WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const NOW = Date.parse("2026-12-18T09:12:00.000Z");
const PENDING: WorkflowStepPending = { since: "2026-12-18T09:00:00.000Z", until: "2026-12-18T11:00:00.000Z", calls: 12, lastAt: "2026-12-18T09:11:30.000Z", nextAt: "2026-12-18T09:12:30.000Z" };
const copies = { en: english.workflows as unknown as Messages["workflows"], ko: korean.workflows as unknown as Messages["workflows"] } as const;
const node = { id: "wait", type: "host.exec", name: "Wait for the build", config: { command: "ready" }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;

/** A command between two looks, as the server answers it: the last look's output and code are still on the step. */
function stepOf(extra: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    id: "s", nodeId: "wait", nodeType: "host.exec", status: "queued", attempt: 0, branch: null, code: null, message: null, output: { exitCode: 75, stdout: "still building", stderr: "" }, hostId: "h1", waitingFor: "time",
    deadlineAt: null, decision: null, started: true, createdAt: PENDING.since, firstStartedAt: PENDING.since, startedAt: null, finishedAt: null, pending: PENDING, ...extra,
  };
}
const AWAY = { code: "HOST_OFFLINE", message: "The host's agent is not connected" };
const detail = (step: WorkflowStepView): string => render(RunStepDetail, { props: { step, node, session: null, now: NOW } }).body;
const now = (step: WorkflowStepView): string => render(RunNow, { props: { step, node, now: NOW } }).body;
const line = (step: WorkflowStepView): string => render(RunTimeline, { props: { steps: [step], definition: null, selected: null, now: NOW, onSelect: () => {} } }).body;
const textOf = (html: string): string => html.replace(/<!--.*?-->/gsu, "").replace(/<[^>]+>/gu, " ").replace(/\s+/gu, " ");

describe("[TC-PDWEB-526] a command that waits to look again", () => {
  it("[TC-PDWEB-526] is waiting whatever the engine calls the step between two looks, and only between them", () => {
    for (const status of ["queued", "running", "waiting"] as const) expect(stepShownStatus(status, "host.exec", null, stepOf({ status })), status).toBe("waiting");
    expect(statusKind("waiting")).not.toBe("danger");
    const looking = stepOf({ status: "waiting", pending: { ...PENDING, nextAt: null } });
    expect(waitsToLookAgain(looking)).toBe(false);
    expect(stepShownStatus("waiting", "host.exec", null, looking)).toBe("running");
    // Ended, or stopped for a person: the server gives no next look, and one left behind would change nothing.
    for (const status of ["succeeded", "failed", "cancelled", "needs-attention"] as const) expect(stepShownStatus(status, "host.exec", null, stepOf({ status })), status).toBe(status);
    expect(stepShownStatus("queued", "host.exec", null, stepOf({ pending: undefined }))).toBe("queued");
  });

  it("[TC-PDWEB-526] says how often it looked, when it looks next and until when it waits, with the date for another day", () => {
    expect(pendingParts(stepOf(), NOW, copies.en, "en")).toEqual(["Looked 12 times", "looks again at 09:12:30", "waits until 11:00:00"]);
    const ko = korean.workflows.runView.pending;
    const said = [fmt(ko.looked, { count: 12 }), fmt(ko.next, { time: "09:12:30" }), fmt(ko.until, { time: "11:00:00" })];
    expect(pendingParts(stepOf(), NOW, copies.ko, "ko")).toEqual(said);
    expect(pendingShort(stepOf(), NOW, copies.ko, "ko")).toBe(said.slice(0, 2).join(", "));
    const parts = (extra: Partial<WorkflowStepPending>): string[] => pendingParts(stepOf({ pending: { ...PENDING, ...extra } }), NOW, copies.en, "en");
    expect(parts({ calls: 1 })[0]).toBe("Looked once");
    expect(parts({ calls: 0, lastAt: null })[0]).toBe("Not looked yet");
    expect(parts({ nextAt: "2026-12-18T09:11:59.000Z" })[1]).toBe("looks again now");
    expect(parts({ until: "2026-12-25T09:00:00.000Z" })[2]).toMatch(/25/u);
    expect(parts({ nextAt: null })).toEqual(["Looked 12 times", "waits until 11:00:00"]);
  });

  it("[TC-PDWEB-526] is no error on the line, in the card above or in the step's detail, with its host away too", () => {
    for (const step of [stepOf(), stepOf(AWAY), stepOf({ ...AWAY, status: "waiting", startedAt: PENDING.since })]) {
      for (const html of [detail(step), now(step), line(step)]) {
        expect(html).not.toMatch(/text-status-danger|border-s-status-warning|workflow-step-message/u);
        expect(textOf(html)).not.toMatch(/HOST_OFFLINE|is not connected\. Try the step again/u);
        expect(textOf(html)).toContain("Looked 12 times");
      }
      expect(line(step)).toContain('data-status="waiting"');
      // Nobody has to answer it: not the colour that calls a person either.
      for (const html of [now(step), line(step)]) expect([html.includes("text-status-info"), html.includes("text-status-warning")]).toEqual([true, false]);
    }
    const away = english.workflows.runView.pending.away;
    for (const draw of [detail, now]) {
      expect(textOf(draw(stepOf(AWAY)))).toContain(away);
      expect(textOf(draw(stepOf()))).not.toContain(away);
    }
    // The exit code below it is the last look's, not how the step ended.
    expect(textOf(detail(stepOf()))).toContain(`${english.workflows.runView.rows.lastExitCode} 75`);
  });

  it("[TC-PDWEB-526] once the time is over it is a failure like any other, and still says how often it was not ready", () => {
    const over = stepOf({ status: "failed", code: "EXEC_PENDING_TIMEOUT", message: "English from the server", startedAt: PENDING.since, finishedAt: PENDING.until, pending: { ...PENDING, calls: 120, lastAt: PENDING.until, nextAt: null } });
    const html = detail(over);
    expect(html).toContain("text-status-danger");
    expect(textOf(html)).toContain(english.workflows.runView.codes.EXEC_PENDING_TIMEOUT);
    expect(textOf(html)).toContain("Was not ready 120 times · last at");
    expect(textOf(html)).toContain(`${english.workflows.runView.rows.exitCode} 75`);
    expect(textOf(html)).not.toContain("waits until");
    // The call it succeeded with is not among the ones the server counts.
    const done = (calls: number) => pendingParts(stepOf({ status: "succeeded", pending: { ...PENDING, calls, nextAt: null } }), NOW, copies.en, "en")[0];
    expect([done(1), done(2)]).toEqual(["Was not ready once", "Was not ready 2 times"]);
    expect(detail(stepOf({ pending: undefined }))).not.toContain("workflow-step-pending");
  });
});
