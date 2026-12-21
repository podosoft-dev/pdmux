import { ApiError } from "@podosoft/podokit-api-client";
import type { WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { continueFailureWords } from "../src/lib/workflows/continue-failure";
import { heldBackWords, issueFilesOf, temporaryWords, wouldSendOf } from "../src/lib/workflows/dry-run-view";
import { savedOf } from "../src/lib/workflows/queue-text";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: en } } }));
const posted: unknown[] = [];
vi.mock("#lib/api.js", () => ({ api: { post: async (_path: string, body: unknown) => (posted.push(body), { run: { id: "r" } }) } }));

type Graph = Pick<WorkflowDefinition, "nodes" | "edges">;
/** `a>b` draws an edge; a node's type is its name's first word. */
function graph(nodes: Record<string, Record<string, unknown>>, edges: string[]): Graph {
  const types: Record<string, string> = { read: "issue.get", plain: "issue.get", judge: "agent.judge", tell: "notify" };
  return {
    nodes: Object.entries(nodes).map(([id, config]) => ({ id, type: types[id] ?? "host.exec", config, position: { x: 0, y: 0 } })),
    edges: edges.map((edge, index) => ({ id: `e${index}`, from: edge.split(">")[0], to: edge.split(">")[1], when: "success" })),
  } as unknown as Graph;
}
const FOLDER = "pdmux-issues/dry-run-4f0c2a1e-9b7d-4c3a-8e21-5d6f7a8b9c0d/7";
const OUTPUT = {
  key: "OPS-1", saved: { folder: FOLDER, issuePath: `${FOLDER}/issue.md`, issueCut: false, files: [], bytes: 1, temporary: true }, skipped: [],
  sent: false, wouldSend: { kind: "save", host: "build-2", folder: "work/one", files: [{ path: "issue.md", size: 1 }], skipped: [] },
};

describe("[TC-PDWEB-427] [TC-PDWEB-428] what the run dialog offers for a workflow's issue files", () => {
  it("[TC-PDAUTO-701] retains the issue file warning even when call arguments are withheld", () => {
    const body = graph({ read: { save: { folder: "review" } }, judge: {} }, ["read>judge"]);
    const call = { id: "review", type: "block.call", config: { block: "fetch" }, position: { x: 0, y: 0 } };
    const blocks = [{ id: "fetch", inputs: ["key"], entry: "read", exits: [{ from: "judge", when: "yes", result: "done" }], ...body }];
    expect(issueFilesOf({ nodes: [call], edges: [], blocks })).toEqual({ saves: true, judged: true });
    expect(issueFilesOf({ nodes: [], edges: [], blocks })).toEqual({ saves: false, judged: false });
  });

  it("[TC-PDWEB-427] only a workflow that saves an issue has files to keep", () => {
    expect(issueFilesOf(graph({ read: { save: {} }, tell: {} }, ["read>tell"]))).toEqual({ saves: true, judged: false });
    expect(issueFilesOf(graph({ plain: {}, judge: {} }, ["plain>judge"]))).toEqual({ saves: false, judged: false });
    expect(issueFilesOf(graph({}, []))).toEqual({ saves: false, judged: false });
  });

  it("[TC-PDWEB-428] an AI that decides after such a save, however far after it, would read what is not there", () => {
    expect(issueFilesOf(graph({ read: { save: {} }, make: {}, judge: {} }, ["read>make", "make>judge"]))).toEqual({ saves: true, judged: true });
    // Before it, or on another branch, it reads nothing of it. A line back, as a repeat group has, is walked once.
    expect(issueFilesOf(graph({ judge: {}, read: { save: {} } }, ["judge>read"]))).toEqual({ saves: true, judged: false });
    expect(issueFilesOf(graph({ read: { save: {} }, make: {}, judge: {} }, ["read>make", "make>read", "start>judge"]))).toEqual({ saves: true, judged: false });
  });

  it("[TC-PDWEB-427] asks the server for it only beside a dry run", async () => {
    const { workflowsApi } = await import("../src/lib/workflows/api");
    await workflowsApi.run("w", {}, { dryRun: true, dryRunFiles: true });
    await workflowsApi.run("w", {}, { dryRun: true, dryRunFiles: false });
    await workflowsApi.run("w", {}, { dryRun: false, dryRunFiles: true });
    expect(posted).toEqual([{ inputs: {}, dryRun: true, dryRunFiles: true }, { inputs: {}, dryRun: true }, { inputs: {} }]);
  });
});

describe("[TC-PDWEB-429] the run page says where a dry run's files are and what became of them", () => {
  it("says saved for now, then removed, or not yet, in both languages", () => {
    for (const copy of [en.workflows, ko.workflows]) {
      const words = (run: object) => temporaryWords(OUTPUT, run as never, copy);
      expect(heldBackWords(wouldSendOf(OUTPUT)!, copy).sentence).toBe(copy.dryRun.savedForNow);
      const kept = words({ status: "running", dryRunFiles: "kept" });
      expect(kept).toContain(FOLDER);
      expect(kept).not.toMatch(/[{}]/);
      // A clean-up still reads them.
      expect(words({ status: "failed", dryRunFiles: "kept", cleanup: { status: "running", deadlineAt: null } })).toBe(kept);
      expect(words({ status: "failed", dryRunFiles: "kept", cleanup: { status: "none", deadlineAt: null } })).toBe(copy.dryRun.filesWaiting);
      for (const status of ["succeeded", "cancelled", "handed-over"]) expect(words({ status, dryRunFiles: "kept" })).toBe(copy.dryRun.filesWaiting);
      expect(words({ status: "succeeded", dryRunFiles: "removed" })).toBe(copy.dryRun.filesRemoved);
    }
  });

  it("says nothing of it for a dry run that kept none, and never calls it a save of the run", () => {
    const plain = { ...OUTPUT, saved: { ...OUTPUT.saved, temporary: undefined } };
    expect(temporaryWords(plain, { status: "succeeded" } as never, en.workflows)).toBeNull();
    expect(heldBackWords(wouldSendOf(plain)!, en.workflows).sentence).toBe(en.workflows.dryRun.notSaved);
    expect(temporaryWords(null, { status: "succeeded" } as never, en.workflows)).toBeNull();
    expect(savedOf(OUTPUT)).toBeNull();
  });
});

describe("[TC-PDWEB-429] the step's own panel", () => {
  it("says it under the step, beside what a run would have saved", () => {
    const now = Date.parse("2026-12-16T01:02:03.000Z");
    const step = { id: "s", nodeId: "read", nodeType: "issue.get", nodeName: "Read the issue", status: "succeeded", startedAt: new Date(now).toISOString(), finishedAt: new Date(now).toISOString(), output: OUTPUT } as unknown as WorkflowStepView;
    const shown = (run: object) => render(RunStepDetail, { props: { step, node: null, session: null, now, run: run as never } }).body;
    const { dryRun } = en.workflows;
    expect(shown({ status: "succeeded", dryRunFiles: "removed" })).toContain(dryRun.filesRemoved);
    const waiting = shown({ status: "succeeded", dryRunFiles: "kept" });
    for (const part of [dryRun.savedForNow, dryRun.filesWaiting, "work/one"]) expect(waiting).toContain(part);
    for (const part of [dryRun.notSaved, dryRun.filesRemoved]) expect(waiting).not.toContain(part);
  });
});

describe("[TC-PDFLOW-847] a continue refused because the dry run's files are gone", () => {
  it("names the step to continue from", () => {
    for (const copy of [en.workflows, ko.workflows]) {
      const words = continueFailureWords(new ApiError("CONTINUE_FILES_GONE", "x", 409, { nodeId: "read" }), copy, () => "Read the issue").text;
      expect(words).toContain("“Read the issue”");
      expect(words).not.toBe(continueFailureWords(new ApiError("CONTINUE_SAVED_GONE", "x", 409, { nodeId: "read" }), copy, () => "Read the issue").text);
    }
  });
});
