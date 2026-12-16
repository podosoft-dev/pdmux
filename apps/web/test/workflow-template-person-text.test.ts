/** The gallery's issue template when the coding CLI did not answer: the run goes to a person, though there is no answer to quote. */
import { traceWorkflow, type TraceGiven } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import { TEMPLATE_RUNS, workflowTemplate } from "../src/lib/workflows/templates";
import { unfilledSentence } from "../src/lib/workflows/trace-view";

const FOUND: TraceGiven[] = [
  { nodeId: "find", branch: "found", output: { key: "acme/app#7", title: "Sort the list", number: 7, url: "https://example.com/7" } },
  { nodeId: "read", output: { title: "Sort the list", saved: { folder: ".cache/x" } } },
  { nodeId: "claim", branch: "clear", output: {} },
];

describe("[TC-PDAUTO-170] the issue template hands over when the CLI asks or is interrupted", () => {
  for (const runs of TEMPLATE_RUNS) {
    for (const branch of ["waiting", "interrupted"]) {
      it(`[TC-PDAUTO-170] ${runs}, ${branch}`, () => {
        const definition = workflowTemplate("issueEndToEnd", english.workflows.templates, "en", { connection: "github", project: "acme/app", label: "queue", author: "", progress: null, runs });
        // What the engine keeps of such a task: how the turn stood, and no `value`, because no result file was read.
        const trace = traceWorkflow({ definition, inputs: {}, given: [...FOUND, { nodeId: "work", branch, output: { state: branch } }] });
        expect(trace.end).toMatchObject({ kind: "handed-over", nodeId: "stuck" });
        const stuck = trace.visits.find((visit) => visit.nodeId === "stuck");
        expect(stuck?.inputs.find((input) => input.field === "message")?.value).toMatch(/^acme\/app#7 needs a person\. .*: —$/);
        expect(stuck?.unfilled).toMatchObject([{ expression: "{{ nodes.work.output.value }}", fails: false, marked: true }]);
        expect(stuck?.unfilled.map((item) => unfilledSentence(item, english.workflows))).toEqual([english.workflows.trace.unfilledWhy.MARKED]);
      });
    }
  }
});
