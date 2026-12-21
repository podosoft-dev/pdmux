import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, fieldLabel, fieldMessages, nodeFields } from "../src/lib/workflows/node-form";
import { issueStepSentence } from "../src/lib/workflows/queue-text";

const languages = [["en", en], ["ko", ko]] as const;
const base = { connection: "tracker", project: "acme/app" };
const names = (config: Record<string, unknown>): string[] => nodeFields("issue.find", config).map((field) => field.name);
const set = (config: Record<string, unknown>, name: string, value: unknown): Record<string, unknown> => configWith("issue.find", config, name, value);

/** What a saved definition holds of the step when it is opened again. */
function reopened(config: Record<string, unknown>): unknown {
  const at = { x: 0, y: 0 };
  const saved = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Find", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "find", type: "issue.find", config, position: at }],
    edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
  });
  if (!saved.ok) return saved.issues;
  const read = parseWorkflow(JSON.parse(JSON.stringify(saved.definition)), { stored: true });
  return read.ok ? read.definition.nodes[1]?.config : read.issues;
}

describe("[TC-PDWEB-560] the editor asks whose the last comment is and how old", () => {
  it("[TC-PDWEB-560] a choice of two and a number, after the query and before the order", () => {
    const fields = nodeFields("issue.find", base);
    const at = names(base).indexOf("jql");
    expect(names(base).slice(at, at + 3)).toEqual(["jql", "lastCommentBy", "quietMinutes"]);
    // The issue filters also come before the sort order.
    expect(names(base).indexOf("order")).toBeGreaterThan(at + 2);
    expect(fields.find((field) => field.name === "lastCommentBy")).toMatchObject({ widget: "select", field: { values: ["others", "connection"] } });
    expect(fields.find((field) => field.name === "quietMinutes")).toMatchObject({ widget: "number", field: { min: 1, max: 1_440 } });
  });

  it("[TC-PDWEB-560] what is chosen is saved, is there when it is opened again, and is gone when it is taken out", () => {
    const chosen = set(set(base, "lastCommentBy", "others"), "quietMinutes", 10);
    expect(reopened(chosen)).toEqual({ ...base, lastCommentBy: "others", quietMinutes: 10 });
    const without = set(set(chosen, "lastCommentBy", undefined), "quietMinutes", undefined);
    expect(reopened(without)).toEqual(base);
    expect(Object.keys(without)).toEqual(Object.keys(base));
  });

  it("[TC-PDWEB-560] asking what is new takes both away, for a definition with both is refused", () => {
    const looking = { ...base, peek: true, lastCommentBy: "connection", quietMinutes: 5 };
    expect(names(looking)).toEqual(expect.arrayContaining(["lastCommentBy", "quietMinutes", "recentMinutes"]));
    const recent = set(looking, "recentMinutes", 30);
    expect(reopened(recent)).toEqual({ ...base, peek: true, recentMinutes: 30 });
    for (const name of ["lastCommentBy", "quietMinutes"]) expect(names(recent)).not.toContain(name);
    expect(names(set(recent, "recentMinutes", undefined))).toContain("lastCommentBy");
  });

  it("[TC-PDWEB-560] names the fields, the two choices, the limits and what went wrong in each language", () => {
    for (const [locale, messages] of languages) {
      const copy = messages.workflows;
      const hangul = (text: string) => expect(/[\uac00-\ud7a3]/.test(text), text).toBe(locale === "ko");
      for (const name of ["lastCommentBy", "quietMinutes"] as const) {
        hangul(fieldLabel("issue.find", name, copy as never));
        hangul(copy.fieldRules[name]);
      }
      hangul(copy.values.lastCommentBy.others);
      hangul(copy.values.lastCommentBy.connection);
      // The editor adds the limits by itself: said here too, they would stand there twice.
      expect(copy.fieldRules.quietMinutes).not.toContain("1440");
      // The run's failure names the field as the editor does.
      expect(copy.runView.codes.ISSUE_ACCOUNT_UNKNOWN).toContain(copy.fields.lastCommentBy);
      const node = { type: "issue.find", config: base };
      expect(fieldMessages([{ code: "ISSUE_LABEL_NOT_TEMPLATE", path: "nodes[1].config.labels" }], node, "labels", copy as never)).toEqual([copy.issues.ISSUE_LABEL_NOT_TEMPLATE]);
    }
  });

  it("[TC-PDWEB-560] the run page says that a search which read thirty issues' comments may not have seen all", () => {
    const skipped = { total: 0, reasons: { held: 0, attempts: 0, cooldown: 0, subject: 0, created: 0 }, keys: [], leftOut: 0, boundReached: true, filtered: 30 };
    for (const [, messages] of languages) {
      const copy = messages.workflows.skipped;
      expect(issueStepSentence({ found: false, skipped }, messages.workflows as never)).toBe(`${copy.filtered.replace("{count}", "30")} ${copy.boundReached.replace("{count}", "30")}`);
    }
  });
});
