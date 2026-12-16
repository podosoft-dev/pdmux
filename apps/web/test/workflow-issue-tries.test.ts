import { ISSUE_SKIP_COUNT_STATUSES, ISSUE_SKIP_LIMITS, parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { countedStatuses, resetNeedsRest, withCounted, withReset } from "../src/lib/workflows/issue-skip-form";
import { skipOf, withSkip, type SkipForm } from "../src/lib/workflows/node-form";
import { issueStepSentence } from "../src/lib/workflows/queue-text";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const at = { x: 0, y: 0 };
const form = (block: Record<string, unknown>): SkipForm => skipOf(block) as SkipForm;

/** The panel of an `issue.find` node with this `skip`, as the editor draws it. */
function panel(skip: Record<string, unknown>, messages: unknown = en): string {
  page.data = { locale: messages === ko ? "ko" : "en", messages };
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Queue", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip }, position: at }],
    edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const nothing = (): void => undefined;
  return render(NodePanel, { props: { editor: new WorkflowEditor(parsed.definition), nodeId: "find", hosts: [], editable: true, onDeleteNode: nothing, onCancel: nothing, onApply: nothing } }).body;
}

describe("[TC-PDWEB-421] the editor keeps what counts as a try, whoever wrote it", () => {
  it("[TC-PDWEB-421] reads both keys and writes them back when something else in the block changes", () => {
    const block = { held: "any", maxAttempts: 3, cooldownMinutes: 30, countStatuses: ["failed", "cancelled"], resetOnChange: true };
    expect(form(block)).toEqual(block);
    expect(withSkip(form(block), "cooldownMinutes", 60)).toEqual({ ...block, cooldownMinutes: 60 });
    expect(withSkip(form(block), "maxAttempts", 5)).toEqual({ ...block, maxAttempts: 5 });
    expect(form({ ...block, resetOnChange: false })).toEqual({ ...block, resetOnChange: false });
  });

  it("[TC-PDWEB-421] takes both out with the limit they are about, so the definition still saves", () => {
    expect(withSkip(form({ held: "any", maxAttempts: 3, cooldownMinutes: 30, countStatuses: ["failed"], resetOnChange: true }), "maxAttempts", undefined)).toEqual({ held: "any", cooldownMinutes: 30 });
  });
});

describe("[TC-PDWEB-422] every ending counted is the default and is not written", () => {
  it("[TC-PDWEB-422] taking one out writes the rest in the spec's order; putting it back takes the key out", () => {
    const rule = form({ held: "workflow", maxAttempts: 3 });
    expect(countedStatuses(rule)).toEqual(ISSUE_SKIP_COUNT_STATUSES);
    const without = withCounted(rule, "succeeded", false);
    expect(without).toEqual({ held: "workflow", maxAttempts: 3, countStatuses: ["failed", "cancelled", "handed-over"] });
    expect(withCounted(form(without), "succeeded", true)).toEqual({ held: "workflow", maxAttempts: 3 });
  });

  it("[TC-PDWEB-422] the last one left stays, for a limit that counts nothing is refused", () => {
    const rule = form({ held: "workflow", maxAttempts: 3, countStatuses: ["failed"] });
    expect(withCounted(rule, "failed", false)).toEqual({ held: "workflow", maxAttempts: 3, countStatuses: ["failed"] });
    expect(panel({ maxAttempts: 3, countStatuses: ["failed"] })).toMatch(/<button[^>]*disabled[^>]*data-testid="workflow-skip-count-failed"|<button[^>]*data-testid="workflow-skip-count-failed"[^>]*disabled/);
  });

  it("[TC-PDWEB-422] counting again is written only when it is on", () => {
    expect(withReset(form({ held: "off", maxAttempts: 3 }), true)).toEqual({ held: "off", maxAttempts: 3, resetOnChange: true });
    expect(withReset(form({ held: "off", maxAttempts: 3, resetOnChange: true }), false)).toEqual({ held: "off", maxAttempts: 3 });
  });
});

describe("[TC-PDWEB-423] the two settings are there only beside a limit, in both languages", () => {
  it("[TC-PDWEB-423] draws them with a limit on tries and not without one", () => {
    const drawn = panel({ maxAttempts: 3 });
    for (const marker of ["workflow-skip-count", "workflow-skip-reset", ...ISSUE_SKIP_COUNT_STATUSES.map((status) => `workflow-skip-count-${status}`)]) expect(drawn).toContain(`data-testid="${marker}"`);
    const without = panel({ cooldownMinutes: 30 });
    expect(without).toContain('data-testid="workflow-skip-attempts"');
    expect(without).not.toMatch(/workflow-skip-count|workflow-skip-reset/);
  });

  it("[TC-PDWEB-423] says them in Korean and in English", () => {
    for (const key of ["skipCount", "skipCountHint", "skipReset", "skipResetHint"] as const) {
      expect(panel({ maxAttempts: 3 })).toContain(en.workflows.sheet[key]);
      expect(panel({ maxAttempts: 3 }, ko)).toContain(ko.workflows.sheet[key]);
      expect(ko.workflows.sheet[key]).toMatch(/[\uac00-\ud7a3]/);
    }
  });

  it("[TC-PDWEB-423] warns about a bot's changes while the wait after a try is short, and only then", () => {
    const advised = ISSUE_SKIP_LIMITS.resetCooldownAdvised;
    expect([undefined, advised - 1, advised].map((cooldownMinutes) => resetNeedsRest({ held: "off", maxAttempts: 3, resetOnChange: true, ...(cooldownMinutes === undefined ? {} : { cooldownMinutes }) }))).toEqual([true, true, false]);
    expect(resetNeedsRest({ held: "off", maxAttempts: 3 })).toBe(false);
    expect(panel({ maxAttempts: 3, resetOnChange: true })).toContain("workflow-skip-reset-rest");
    expect(panel({ maxAttempts: 3, resetOnChange: true, cooldownMinutes: advised })).not.toContain("workflow-skip-reset-rest");
  });
});

describe("[TC-PDFLOW-797] the run page says what a find passed over, and that tries are counted again", () => {
  it("[TC-PDFLOW-797] names the counts by reason, for a Jira find as for a GitHub one", () => {
    const skipped = { total: 3, reasons: { held: 1, attempts: 1, cooldown: 1, subject: 0 }, leftOut: 0, boundReached: false, keys: [] };
    const words = issueStepSentence({ found: true, skipped }, en.workflows as never) ?? "";
    expect(words).toContain("3");
    expect(words).not.toContain(en.workflows.skipped.attemptsReset);
    expect(issueStepSentence({ found: true, attemptsReset: true, skipped }, en.workflows as never)).toBe(`${en.workflows.skipped.attemptsReset} ${words}`);
    expect(issueStepSentence({ found: true, attemptsReset: true }, ko.workflows as never)).toBe(ko.workflows.skipped.attemptsReset);
    expect(issueStepSentence({ found: true }, en.workflows as never)).toBeNull();
    expect(issueStepSentence(null, en.workflows as never)).toBeNull();
  });
});
