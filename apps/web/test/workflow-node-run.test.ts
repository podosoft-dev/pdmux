import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import RunKindWord from "../src/lib/workflows/components/run-kind-word.svelte";
import RunAhead from "../src/lib/workflows/components/run-ahead.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { filesGone, givenByHand, nodeRunRequest, nodeRunRows } from "../src/lib/workflows/node-run-view";
import { editableNodes, recoverableStep } from "../src/lib/workflows/run-changes";
import { continueOffer } from "../src/lib/workflows/run-continue";
import type { WorkflowRunDetail, WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const at = { x: 0, y: 0 };
const HOST = "11111111-1111-4111-8111-111111111111";
const languages = [["en", en], ["ko", ko]] as const;
const choices = [{ id: "ready", label: "Go", description: "Go on" }, { id: "hold", description: "Stop" }];
const PROMPT = "{{ nodes.read.output.stdout }} {{ nodes.read.output.files.0 }} {{ inputs.depth }} {{ trigger.body.ref }} {{ subject.key }} {{ run.id }}";

function flow(config: Record<string, unknown> = {}): WorkflowDefinition {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Judge", inputs: [{ key: "depth", label: "How deep", type: "number", default: 1 }],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "read", type: "host.exec", name: "Read the plan", config: { hostId: HOST, command: "git", args: [] }, position: at },
      { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: PROMPT, choices, ...config }, position: at },
    ],
    edges: [{ id: "e1", from: "start", to: "read", when: "success" }, { id: "e2", from: "read", to: "judge", when: "success" }, { id: "e3", from: "judge", to: "read", when: "failure" }].slice(0, 2),
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}
const judgeOf = (definition: WorkflowDefinition): WorkflowNode => definition.nodes.find((node) => node.id === "judge")!;
const step = (nodeId: string, over: Partial<WorkflowStepView> = {}): WorkflowStepView => ({
  id: `s-${nodeId}`, nodeId, nodeType: nodeId === "judge" ? "agent.judge" : "host.exec", status: "succeeded", attempt: 0, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null,
  decision: null, started: true, createdAt: "2026-12-16T03:00:00.000Z", startedAt: null, finishedAt: null, ...over,
});
const run = (over: Partial<WorkflowRunDetail> = {}): WorkflowRunDetail => ({
  id: "run-1", workflowId: "w1", workflowName: "Judge", version: 1, revision: 1, status: "succeeded", trigger: "manual", code: null, message: null, ownerId: "o", ownerName: "Owner", startedByName: "Owner",
  createdAt: "2026-12-16T03:00:00.000Z", startedAt: null, finishedAt: null, inputs: { depth: 3 }, steps: [], definition: null, changes: [], ...over,
});
const past = run({ id: "past", steps: [step("read", { output: { exitCode: 0, stdout: "the old plan", files: ["a.ts", "b.ts"] } })], subject: { key: "acme/app#7", url: "https://example.test/7" } });

function panel(locale: string, messages: unknown, options: { definition?: WorkflowDefinition; editable?: boolean; nodeId?: string; ofRun?: boolean } = {}): string {
  page.data = { locale, messages };
  const nothing = (): void => undefined;
  const props = { editor: new WorkflowEditor(options.definition ?? flow()), nodeId: options.nodeId ?? "judge", hosts: [], editable: options.editable ?? true, ...(options.ofRun ? {} : { workflow: { id: "w1", onChanged: () => nothing } }), onDeleteNode: nothing, onCancel: nothing, onApply: nothing };
  return render(NodePanel, { props }).body;
}
const button = (body: string): string => /<button[^>]*data-testid="workflow-node-run-open"[^>]*>/.exec(body)?.[0] ?? "";

describe("[TC-PDWEB-430] the judge's settings have a button that runs only it", () => {
  it("[TC-PDWEB-430] is there in both languages, and off with the reason for a judge with its own command", () => {
    for (const [locale, messages] of languages) {
      const words = messages.workflows.nodeRun;
      const ready = panel(locale, messages);
      expect(ready).toContain(words.open);
      // Why it is off is said only where it is off.
      expect(ready).not.toContain("workflow-node-run-why");
      expect(button(ready)).not.toMatch(/ disabled[ =>]/);
      const own = panel(locale, messages, { definition: flow({ command: "/opt/mine" }) });
      expect(button(own)).toMatch(/ disabled[ =>]/);
      expect(own).toContain(words.hasCommand);
      const theirs = panel(locale, messages, { editable: false });
      expect(button(theirs)).toMatch(/ disabled[ =>]/);
      expect(theirs).toContain(words.notYours);
    }
    expect(ko.workflows.nodeRun.open).not.toBe(en.workflows.nodeRun.open);
  });

  it("[TC-PDWEB-430] is not on another kind of node, nor where the panel edits a step of a run", () => {
    expect(panel("en", en, { nodeId: "read" })).not.toContain("workflow-node-run");
    expect(panel("en", en, { ofRun: true })).not.toContain("workflow-node-run");
  });
});

describe("[TC-PDWEB-430] the values and what is sent", () => {
  const definition = flow();
  const node = judgeOf(definition);
  const ask = (typed: Record<string, string>, from: WorkflowRunDetail | null = past, dirty = false, hostId = "") => nodeRunRequest({ definition, dirty, node, past: from, typed, hostId });

  it("[TC-PDWEB-430] has a line for each value the prompt reads, filled from the run or the defaults", () => {
    expect(nodeRunRows(definition, node, past).map((row) => [row.key, row.from, row.hidden])).toEqual([
      ["nodes.read.output.stdout", "the old plan", false], ["nodes.read.output.files.0", "a.ts", false], ["inputs.depth", "3", false], ["trigger.body.ref", "", true], ["subject.key", "acme/app#7", false],
    ]);
    expect(nodeRunRows(definition, node, null).map((row) => [row.from, row.hidden])).toEqual([["", false], ["", false], ["1", false], ["", false], ["", false]]);
    // A step the run had not finished has no value to take, which is what the server says too.
    const open = run({ steps: [step("read", { status: "running", output: { stdout: "half" } })] });
    expect(nodeRunRows(definition, node, open)[0]?.from).toBe("");
  });

  it("[TC-PDWEB-430] sends only what was changed, a step's output whole, a number as a number", () => {
    expect(ask({})).toEqual({ nodeId: "judge", fromRunId: "past" });
    expect(ask({ "nodes.read.output.stdout": "the old plan" })).toEqual({ nodeId: "judge", fromRunId: "past" });
    expect(ask({ "nodes.read.output.stdout": "mine", "nodes.read.output.files.0": "c.ts", "inputs.depth": "5" })).toEqual({
      nodeId: "judge", fromRunId: "past", outputs: [{ nodeId: "read", output: { exitCode: 0, stdout: "mine", files: ["c.ts", "b.ts"] } }], inputs: { depth: 5 },
    });
    // Emptied on purpose is an empty text, not a missing value.
    expect(ask({ "nodes.read.output.stdout": "" }).outputs?.[0]?.output).toMatchObject({ stdout: "" });
    expect(ask({ "nodes.read.output.stdout": "x", "trigger.body.ref": "main", "subject.key": "acme/app#9" }, null)).toEqual({
      nodeId: "judge", outputs: [{ nodeId: "read", output: { stdout: "x" } }], trigger: { body: { ref: "main" } }, subject: "acme/app#9",
    });
    expect(ask({ "subject.key": "acme/app#9" })).toMatchObject({ subject: "acme/app#9", subjectUrl: "https://example.test/7" });
    // The past run's own were not changed here.
    expect(past.steps[0]?.output).toEqual({ exitCode: 0, stdout: "the old plan", files: ["a.ts", "b.ts"] });
  });

  it("[TC-PDWEB-430] sends the draft only when it is not what is saved, and the host only when one was chosen", () => {
    expect(ask({}, past, true, HOST)).toEqual({ nodeId: "judge", fromRunId: "past", definition, hostId: HOST });
  });

  it("[TC-PDWEB-430] says when the run's issue files were removed", () => {
    expect(filesGone(past)).toBe(false);
    expect(filesGone(run({ steps: [step("get", { output: { saved: { path: "/tmp/x", temporary: true } } })] }))).toBe(true);
    expect(filesGone(run({ steps: [step("get", { output: { saved: { path: "/srv/x" } } })] }))).toBe(false);
  });
});

describe("[TC-PDWEB-432] a run of one node says so wherever it is shown", () => {
  const only = run({ onlyNodeId: "judge", dryRun: true, status: "failed", steps: [step("read", { carriedFromRunId: "run-1" }), step("judge", { status: "failed", code: "JUDGE_NO_ANSWER" })] });

  it("[TC-PDWEB-432] in both languages: beside its state, at the value a person gave, and at a step that never ran", () => {
    for (const [locale, messages] of languages) {
      page.data = { locale, messages };
      const words = messages.workflows.nodeRun;
      const word = (over: Partial<WorkflowRunDetail>): string => render(RunKindWord, { props: { run: { ...only, ...over }, at: "workflow-run" } }).body;
      expect(word({})).toContain(`>${words.word}</span>`);
      // Not "dry run" beside it or instead: it really asked the AI.
      expect(word({})).not.toContain("dry-word");
      expect(word({ onlyNodeId: undefined })).toContain(`>${messages.workflows.dryRun.word}</span>`);
      expect(word({ onlyNodeId: undefined, dryRun: undefined })).not.toContain("<span");
      const line = (byHand: string | null): string => render(RunTimeline, { props: { steps: only.steps, definition: flow(), selected: null, now: Date.now(), onSelect: () => undefined, byHand } }).body;
      expect(line("run-1")).toContain(`>${words.byHand}</span>`);
      expect(line(null)).not.toContain(`>${words.byHand}</span>`);
      expect(render(RunAhead, { props: { title: "Judge", nodeId: "judge", why: words.notRun } }).body).toContain(words.notRun);
    }
    expect(givenByHand(only, only.steps[0]!)).toBe(true);
    expect(givenByHand(only, { carriedFromRunId: "past" })).toBe(false);
    expect(givenByHand(run(), { carriedFromRunId: "run-1" })).toBe(false);
    for (const key of ["word", "byHand", "notRun"] as const) expect(ko.workflows.nodeRun[key]).not.toBe(en.workflows.nodeRun[key]);
  });

  it("[TC-PDWEB-432] offers its node again and nothing else: no change, no going on from it", () => {
    const definition = flow();
    expect(recoverableStep(only, definition, only.steps)?.nodeId).toBe("judge");
    // Its graph has a step that did not run, and that one is not ahead of it.
    const asking = [step("judge", { status: "waiting" })];
    expect([...editableNodes({ ...only, status: "running", onlyNodeId: undefined }, definition, asking)]).toEqual(["read"]);
    expect([...editableNodes({ ...only, status: "running" }, definition, asking)]).toEqual([]);
    expect(continueOffer(only, definition, "judge")).toBeNull();
    // The same run without the mark is an ordinary one.
    expect(continueOffer({ ...only, onlyNodeId: undefined }, definition, "judge")).not.toBeNull();
  });
});
