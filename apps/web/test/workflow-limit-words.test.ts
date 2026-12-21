import { parseWorkflow, WORKFLOW_LIMITS, WORKFLOW_SCHEMA, type WorkflowIssue } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { issueText } from "../src/lib/workflows/node-form";
import { problemLines, refusedLines } from "../src/lib/workflows/wording";

/** What the editor and the import window say of a workflow past a limit: what there is too much of, and by how much. */
type Copy = Parameters<typeof issueText>[1];
const english = en.workflows as unknown as Copy;
const korean = ko.workflows as unknown as Copy;

function tooLarge(): WorkflowIssue[] {
  const steps = Array.from({ length: 214 }, (_, i) => ({ id: `s${i}`, type: i === 0 ? "trigger.manual" : "delay", config: i === 0 ? {} : { ms: 1_000 } }));
  const edges = Array.from({ length: 1_401 }, (_, i) => ({ id: `e${i}`, from: `s${i % 213}`, to: `s${(i % 213) + 1}`, when: "success" }));
  const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Large", description: "x".repeat(4_250), inputs: [], nodes: steps, edges, layout: "auto" });
  return parsed.ok ? [] : parsed.issues.filter((issue) => issue.over);
}

describe("[TC-PDAUTO-682] a workflow past a limit", () => {
  it("is said with what it has, what there may be, and how much to take away, in both languages", () => {
    const issues = tooLarge();
    expect(issues.map((issue) => issueText(issue, english))).toEqual([
      "A description has at most 4,000 characters. This one has 4,250, 250 too many.",
      "A workflow has at most 200 steps, those in repeat groups included. This one has 214, 14 too many.",
      "A workflow has at most 400 connections. This one has 1,401, 1,001 too many.",
    ]);
    for (const issue of issues) {
      const said = issueText(issue, korean);
      for (const number of [issue.over!.limit, issue.over!.count, issue.over!.count - issue.over!.limit]) expect(said).toContain(number.toLocaleString("en-US"));
      expect(said).not.toContain("{");
    }
    expect(issues.map((issue) => issue.over!.limit)).toEqual([WORKFLOW_LIMITS.description, WORKFLOW_LIMITS.nodes, WORKFLOW_LIMITS.edges]);
  });

  it("is said the same where the server refused it, and by the code alone when its numbers are not there", () => {
    const issues = tooLarge();
    const refused = new ApiError("WORKFLOW_INVALID", "The workflow has problems; see details", 400, { issues: JSON.parse(JSON.stringify(issues)) as unknown });
    expect(refusedLines(refused, english)).toEqual(problemLines(issues, english));
    const broken = new ApiError("WORKFLOW_INVALID", "The workflow has problems; see details", 400, { issues: [{ path: "nodes", code: "TOO_MANY_NODES", over: { count: "many" } }, { path: "name", code: "FIELD_INVALID" }] });
    expect(refusedLines(broken, english)).toEqual([`nodes: ${english.issues.other}`, `name: ${english.issues.FIELD_INVALID}`]);
  });
});
