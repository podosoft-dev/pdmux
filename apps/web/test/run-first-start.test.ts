import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunNow from "../src/lib/workflows/components/run-now.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
vi.mock("$app/state", () => ({ page }));

const NOW = Date.parse("2026-12-24T09:00:10.000Z");
const AT = "2026-12-24T09:00:00.000Z";
const stepOf = (extra: Partial<WorkflowStepView>): WorkflowStepView => ({
  id: "s", nodeId: "n", nodeType: "session.pick", status: "waiting", attempt: 1, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: "pick",
  deadlineAt: null, decision: null, started: true, createdAt: AT, firstStartedAt: AT, startedAt: AT, finishedAt: null, ...extra,
});
const text = (html: string): string => html.replace(/<!--[^>]*-->/g, "").replace(/<[^>]+>/g, " ").replaceAll("&#39;", "'").replaceAll("&amp;", "&");
/** The card above the timeline and the step's detail, as a reader sees them. */
const drawn = (step: WorkflowStepView): string[] => [
  text(render(RunNow, { props: { step, node: null, now: NOW } }).body),
  text(/data-testid="workflow-step-(?:waiting|message)"[^>]*>([\s\S]*?)<\/p>/.exec(render(RunStepDetail, { props: { step, node: null, session: null, now: NOW } }).body)?.[1] ?? ""),
];
const LOCALES = [["en", english], ["ko", korean]] as const;

describe("a CLI that is new on a host", () => {
  it("[TC-PDAUTO-825] a pick that every host in reach keeps waiting for its AI CLI says that, and not that no session is free", () => {
    const [installing, signedOut] = ["program-installing", "program-signed-out"];
    for (const [locale, messages] of LOCALES) {
      page.data = { locale, messages };
      const { waits } = messages.workflows.runView.pick;
      const usual = messages.workflows.runView.waitingFor.pick;
      for (const [reasons, said, more] of [
        [[installing], waits["program-installing"]], [[signedOut, signedOut], waits["program-signed-out"]], [[signedOut, installing], waits.both],
        // Something else keeps one of them, one is not listed, none is known: the usual words.
        [[signedOut, "no-session"], usual], [[installing, "offline"], usual], [[signedOut], usual, 3], [[], usual],
      ] as [string[], string, number?][]) {
        const skipped = reasons.map((reason, at) => ({ hostId: `h${at}`, hostLabel: `build-${at}`, reason, sessions: [] }));
        for (const shown of drawn(stepOf({ output: { skipped, ...(more ? { skippedMore: more } : {}) } }))) {
          expect([locale, reasons, shown.includes(said), said === usual || !shown.includes(usual)]).toEqual([locale, reasons, true, true]);
        }
      }
    }
  });

  it("[TC-PDAUTO-825] a start that took too long says that the first questions or a sign-in may be waiting in the session", () => {
    for (const word of ["first questions", "sign-in", "session"]) expect(english.workflows.runView.codes.START_TIMEOUT).toContain(word);
    // The Korean one is as long: neither language was left at the sentence that only says "not in time".
    expect(korean.workflows.runView.codes.START_TIMEOUT.split(". ")).toHaveLength(3);
    for (const [locale, messages] of LOCALES) {
      page.data = { locale, messages };
      const step = stepOf({ nodeType: "agent.start", status: "needs-attention", waitingFor: null, code: "START_TIMEOUT", message: "claude did not become ready in time" });
      for (const shown of drawn(step)) expect(shown).toContain(messages.workflows.runView.codes.START_TIMEOUT);
    }
  });
});
