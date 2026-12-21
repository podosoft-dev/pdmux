import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, nodeFields, skipOf, withSkip } from "../src/lib/workflows/node-form";
import { issueResult } from "../src/lib/workflows/queue-text";
import { wouldSendOf, wouldSendRows } from "../src/lib/workflows/dry-run-view";

const stages = Array.from({ length: 36 }, (_, i) => ({ id: "stage-" + i, jira: { statuses: [String(i)] }, peopleOnly: i === 0 }));
function check(type: string, config: object, mapping = stages): string[] {
  const result = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Review", inputs: [], issues: { stages: mapping, state: ["watch"] },
    nodes: [{ id: "start", type: "trigger.manual", config: {} }, { id: "work", type, config }],
    edges: [{ id: "e1", from: "start", to: "work", when: "success" }],
  });
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

describe("Workflow issue editor", () => {
  it("[TC-PDWEB-562] accepts many stages and rejects overlapping mappings and automatic moves from protected stages", () => {
    const config = { connection: "jira", to: "stage-35" };
    expect(check("issue.move", config)).toEqual([]);
    expect(check("issue.move", { ...config, from: ["stage-0"] })).toContain("STAGE_PEOPLE_ONLY");
    expect(check("issue.move", config, [...stages, { ...stages[0]!, id: "extra" }])).toContain("STAGES_OVERLAP");
  });

  it("[TC-PDAUTO-654] validates names in values and references", () => {
    expect(check("subject.set", { values: { missing: "" } })).toContain("SUBJECT_STATE_UNKNOWN");
    expect(check("subject.set", { values: { watch: "{{ subject.state.missing }}" } })).toContain("TEMPLATE_UNKNOWN_SUBJECT");
    expect(check("subject.set", { values: { watch: "{{ subject.state.watch }}" } })).toEqual([]);
  });

  it("[TC-PDAUTO-655] only offers state comparisons to searches that read each issue", () => {
    const queue = { connection: "jira", state: { watch: { is: "" } }, peek: true };
    const recent = configWith("issue.find", queue, "recentMinutes", 30);
    expect(recent).not.toHaveProperty("state");
    expect(nodeFields("issue.find", recent).map((spec) => spec.name)).not.toContain("state");
    expect(check("issue.find", { ...queue, state: { watch: { is: "{{ subject.key }}" } } })).toContain("FIELD_INVALID");
  });

  it("[TC-PDAUTO-660] keeps the explicit retention choice through other edits and leaves old searches unchanged", () => {
    expect(withSkip(skipOf({ held: "any", remember: "always" })!, "maxAttempts", 4)).toEqual({ held: "any", remember: "always", maxAttempts: 4 });
    expect(skipOf({ held: "any" })).toEqual({ held: "any" });
  });

  it("[TC-PDWEB-564] validates held issues and quiet time before reopening", () => {
    const reopen = { stages: ["stage-1"], quietMinutes: 0 };
    expect(check("issue.find", { connection: "jira", reopen })).toContain("FIELD_INVALID");
    const config = { connection: "jira", skip: { held: "workflow" }, reopen };
    expect(check("issue.find", config)).toEqual([]);
    expect(check("issue.find", { ...config, reopen: { ...reopen, quietMinutes: -1 } })).toContain("FIELD_INVALID");
  });

  it("[TC-PDAUTO-677] reports an exact count or a lower bound only for an issue search", () => {
    const config = { connection: "jira", count: true, peek: true };
    expect(check("issue.find", config)).toEqual([]);
    expect(configWith("issue.find", config, "peek", false)).not.toHaveProperty("count");
    for (const copy of [en.workflows, ko.workflows]) {
      expect(issueResult("issue.find", { count: 0 }, copy)?.summary).toBe(copy.issueEditor.total.replace("{count}", "0"));
      expect(issueResult("issue.find", { count: 90, countMore: true }, copy)?.summary).toBe(copy.issueEditor.atLeast.replace("{count}", "90"));
      expect(issueResult("session.look", { count: 0 }, copy)).toBeNull();
    }
  });

  it("[TC-PDAUTO-658] previews a remembered value, a cleared value and an issue move", () => {
    const preview = (wouldSend: object): string[] => wouldSendRows(wouldSendOf({ sent: false, wouldSend })!, en.workflows).map((row) => row.text);
    expect(preview({ kind: "subject-state", values: { watch: "yes", previous: "" } })).toEqual(["yes", en.workflows.issueEditor.clear]);
    expect(preview({ kind: "issue-move", key: "OPS-2", from: "open", to: "working", comment: "Checking" })).toEqual(["OPS-2", "open", "working", "Checking"]);
  });
});
