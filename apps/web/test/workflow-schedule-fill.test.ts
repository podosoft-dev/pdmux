/** `fill` of a schedule: its switch in the editor, and what it says when the schedule could not stop. */
import { describe, expect, it } from "vitest";
import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, fieldMessages, nodeFields } from "../src/lib/workflows/node-form";

const position = { x: 0, y: 0 };
const cron = { cron: "*/10 * * * *", timezone: "UTC" };
const find = { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app", skip: { held: "workflow" } }, position };
function messages(words: typeof english, others: unknown[], concurrency?: Record<string, unknown>): string[] {
  const node = { id: "start", type: "trigger.schedule", config: { ...cron, fill: true }, position };
  const result = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Queue", inputs: [], nodes: [node, ...others], edges: others.length ? [{ id: "e", from: "start", to: "find", when: "success" }] : [], ...(concurrency ? { concurrency } : {}) });
  return fieldMessages(result.ok ? [] : result.issues, node, "fill", words.workflows);
}

describe("[TC-PDAUTO-775] the switch that fills the free places", () => {
  it("[TC-PDAUTO-775] stands under the schedule, and belongs to no other trigger", () => {
    expect(nodeFields("trigger.schedule", cron).map(({ name, widget }) => [name, widget])).toEqual([["cron", "schedule"], ["fill", "switch"]]);
    expect(nodeFields("trigger.webhook").map(({ name }) => name)).not.toContain("fill");
    expect(configWith("trigger.schedule", cron, "fill", true)).toEqual({ ...cron, fill: true });
  });

  it.each([["en", english], ["ko", korean as typeof english]] as const)("[TC-PDAUTO-775] says what is missing, in words (%s)", (_lang, words) => {
    const { SCHEDULE_FILL_NEEDS_LIMIT: limit, SCHEDULE_FILL_NEEDS_FIND: issue, SCHEDULE_FILL_EXCLUSIVE: alone } = words.workflows.issues;
    expect(messages(words, [])).toEqual([limit, issue]);
    expect(messages(words, [find])).toEqual([limit]);
    expect(messages(words, [find], { maxRuns: 3, group: "release", mode: "exclusive" })).toEqual([alone]);
    expect(messages(words, [find], { maxRuns: 3 })).toEqual([]);
  });
});
