import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

/** A step that stopped with a message of its own: its line says the step's name, then the message. */
const stopped: WorkflowStepView = {
  id: "s-ask", nodeId: "ask", nodeType: "approval", status: "failed", attempt: 1, branch: null, code: null,
  message: "The person who could answer left the team.", output: null, hostId: null, waitingFor: null, deadlineAt: null,
  decision: null, started: true, createdAt: "2026-12-14T01:00:00.000Z", startedAt: "2026-12-14T01:00:00.000Z",
  finishedAt: "2026-12-14T01:03:00.000Z",
};

/** The name line of each timeline row: its class and its text as a reader sees it (tags and markers taken out). */
function nameLines(body: string): Array<{ className: string; text: string }> {
  const clean = body.replace(/<!--[\s\S]*?-->/g, "");
  return [...clean.matchAll(/<span class="([^"]*\btruncate\b[^"]*)">([\s\S]*?)<\/span>/g)].map((match) => ({
    className: match[1] ?? "",
    text: (match[2] ?? "").replace(/<[^>]+>/g, ""),
  }));
}

describe("[TC-PDFLOW-529] a timeline row's separator has a space on both sides and never starts a line", () => {
  it("reads the step's name, a spaced dot, then what it said, in both languages", () => {
    const now = Date.parse("2026-12-14T01:10:00Z");
    for (const [locale, messages] of [["en", english], ["ko", korean]] as const) {
      page.data = { locale, messages };
      const body = render(RunTimeline, { props: { steps: [stopped], definition: null, selected: null, now, onSelect: () => undefined } }).body;
      const said = nameLines(body).find((line) => line.text.includes(stopped.message ?? ""));
      expect(said, `${locale}: no row says the step's message`).toBeDefined();
      const name = messages.workflows.nodeTypes.approval.label;
      // Svelte trims the space at the start of an {#if} block, so a dot written there sticks to the name.
      expect(said?.text, `${locale}: the dot is not spaced on both sides`).toBe(`${name} · ${stopped.message}`);
      // The line is one line that cuts with an ellipsis, so no wrap can put the dot at a line's start.
      expect(said?.className.split(/\s+/), `${locale}: the line can wrap`).toContain("truncate");
    }
  });
});
