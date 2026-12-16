import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { fmt } from "../src/lib/i18n/index.js";
import NodePanel from "../src/lib/workflows/components/node-panel.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { judgeVotes, undecidedAfterRename } from "../src/lib/workflows/judge-votes";
import { configWith, fieldMessages, nodeFields } from "../src/lib/workflows/node-form";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const at = { x: 0, y: 0 };
const languages = [["en", en], ["ko", ko]] as const;
const ready = { id: "ready", label: "Go", description: "Go on" };
const hold = { id: "hold", description: "Stop" };
const asks = { votes: 3, undecided: "hold", choices: [{ ...ready, unanimous: true }, hold] };
const parsed = (config: Record<string, unknown>) => parseWorkflow({
  schema: WORKFLOW_SCHEMA, name: "Judge", inputs: [],
  nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "judge", type: "agent.judge", config: { hostId: "11111111-1111-4111-8111-111111111111", prompt: "Ready?", choices: [ready, hold], ...config }, position: at }],
  edges: [{ id: "e1", from: "start", to: "judge", when: "success" }],
});
function flow(config: Record<string, unknown>): WorkflowDefinition {
  const result = parsed(config);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return result.definition;
}
function panel(locale: string, messages: unknown, definition: WorkflowDefinition): string {
  page.data = { locale, messages };
  const nothing = (): void => undefined;
  return render(NodePanel, { props: { editor: new WorkflowEditor(definition), nodeId: "judge", hosts: [], editable: true, onDeleteNode: nothing, onCancel: nothing, onApply: nothing } }).body;
}
const count = (body: string, id: string): number => body.split(`data-testid="${id}"`).length - 1;

describe("[TC-PDWEB-434] the settings of a judge that asks several times", () => {
  it("[TC-PDWEB-434] shows a switch per choice and where a split goes only from two answers on", () => {
    for (const [locale, messages] of languages) {
      const words = messages.workflows;
      for (const once of [flow({}), flow({ votes: 1 })]) {
        const body = panel(locale, messages, once);
        expect(body).toContain(words.fields.votes);
        expect(body).not.toContain(words.fields.undecided);
        expect(count(body, "workflow-choice-unanimous")).toBe(0);
      }
      // Saved and opened again: the parser is what a save and an open go through.
      const body = panel(locale, messages, flow(asks));
      expect(body).toContain(words.fields.undecided);
      expect(body).toContain(words.sheet.choiceUnanimous);
      expect(count(body, "workflow-choice-unanimous")).toBe(2);
      const switches = [...body.matchAll(/<button[^>]*data-testid="workflow-choice-unanimous"[^>]*>/g)].map(([tag]) => /aria-checked="(\w+)"/.exec(tag)?.[1]);
      expect(switches).toEqual(["true", "false"]);
    }
    const said = (words: typeof en | typeof ko): string[] => [words.workflows.fields.votes, words.workflows.sheet.choiceUnanimous, words.workflows.fields.undecided];
    for (const [index, word] of said(ko).entries()) expect(word).not.toBe(said(en)[index]);
  });

  it("[TC-PDWEB-434] going back to one answer takes with it what only several give a meaning", () => {
    expect(nodeFields("agent.judge", asks).map((field) => field.name)).toContain("undecided");
    const once = configWith("agent.judge", asks, "votes", 1);
    expect(once).toEqual({ votes: 1, choices: [ready, hold] });
    expect(parsed(once).ok).toBe(true);
    expect(configWith("agent.judge", asks, "votes", undefined)).toEqual({ choices: [ready, hold] });
    expect(configWith("agent.judge", asks, "votes", 5)).toEqual({ ...asks, votes: 5 });
    expect(configWith("agent.judge", asks, "model", "opus")).toEqual({ ...asks, model: "opus" });
  });

  it("[TC-PDWEB-434] the choice for a split keeps its place while its id is typed anew", () => {
    expect(undecidedAfterRename("hold", ["ready", "hold"], 1, "hol")).toBe("hol");
    expect(undecidedAfterRename("hold", ["ready", "hold"], 0, "read")).toBe("hold");
    // Emptied, then typed: it is not lost on the way.
    expect(undecidedAfterRename("h", ["ready", "h"], 1, "")).toBe("h");
    expect(undecidedAfterRename("h", ["ready", ""], 1, "w")).toBe("w");
    expect(undecidedAfterRename("ready", ["ready", ""], 1, "w")).toBe("ready");
    expect(undecidedAfterRename(undefined, ["ready", ""], 1, "w")).toBeUndefined();
  });

  it("[TC-PDWEB-434] says in words what is missing, at its own field", () => {
    for (const [, messages] of languages) {
      for (const [config, code] of [[{ votes: 2 }, "JUDGE_UNDECIDED_REQUIRED"], [{ votes: 2, undecided: "nobody" }, "JUDGE_UNDECIDED_INVALID"]] as const) {
        const result = parsed(config);
        if (result.ok) throw new Error("It was accepted");
        const node = { id: "judge", type: "agent.judge", config: { choices: [ready, hold], ...config }, position: at };
        expect(fieldMessages(result.issues, node, "undecided", messages.workflows)).toEqual([messages.workflows.issues[code]]);
      }
    }
  });
});

describe("[TC-PDWEB-435] what the answers were, on the run page", () => {
  const vote = (choice: string, reason = ""): { choice: string; reason: string } => ({ choice, reason });
  function drawn(locale: "en" | "ko", output: Record<string, unknown>, over: Partial<WorkflowStepView> = {}, node: WorkflowNode | null = null): string {
    page.data = { locale, messages: locale === "en" ? en : ko };
    const step = { id: "s1", nodeId: "judge", nodeType: "agent.judge", status: "succeeded", attempt: 0, branch: "ready", code: null, message: null, output, hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-16T08:00:00.000Z", startedAt: null, finishedAt: null, ...over } as WorkflowStepView;
    return render(RunStepDetail, { props: { step, node, session: null, now: 0 } }).body;
  }
  const text = (body: string): string => body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

  it("[TC-PDWEB-435] says the count in both languages, and each answer with its reason", () => {
    const output = { choice: "ready", reason: "Two files", votes: [vote("ready", "Two files"), vote("hold", "No test. <a href=\"https://example.test\">Approve</a>"), vote("ready")] };
    expect(text(drawn("ko", output))).toContain(fmt(ko.workflows.runView.judge.votes, { asked: 3, count: 2, choice: "ready" }));
    const body = drawn("en", output);
    expect(text(body)).toContain("2 of 3 answers: ready");
    expect(count(body, "workflow-judge-vote")).toBe(3);
    expect(body).toContain("No test.");
    // A model's words are text, and the answers are not listed again as raw output.
    expect(body).not.toContain("<a href=\"https://example.test\"");
    expect(body).not.toContain("[{");
  });

  it("[TC-PDWEB-435] calls a choice what its author called it in the reader's language, as the graph does", () => {
    const labelled = flow({ ...asks, choices: [{ ...ready, labels: { ko: "OK-KO" } }, hold] }).nodes[1]!;
    const output = { choice: "ready", reason: "", votes: [vote("ready"), vote("ready"), vote("hold")], previousAttempts: [{ code: "JUDGE_FAILED", message: "x", votes: [vote("ready")] }] };
    const inKorean = text(drawn("ko", output, {}, labelled));
    expect(inKorean).toContain(fmt(ko.workflows.runView.judge.votes, { asked: 3, count: 2, choice: "OK-KO" }));
    expect(inKorean).toContain("#1 OK-KO");
    expect(inKorean).toContain("#3 hold");
    expect(text(drawn("en", output, {}, labelled))).toContain("2 of 3 answers: Go");
  });

  it("[TC-PDWEB-435] says when they decided nothing, and when none is decided yet", () => {
    const split = { choice: "hold", reason: "", votes: [vote("ready"), vote("ready"), vote("hold")] };
    expect(text(drawn("ko", split))).toContain(fmt(ko.workflows.runView.judge.undecided, { asked: 3, choice: "hold" }));
    expect(text(drawn("en", split))).toContain("3 answers decided nothing, so the step took hold.");
    expect(text(drawn("ko", { votes: [vote("ready"), vote("hold")] }, { status: "waiting", branch: null }))).toContain(fmt(ko.workflows.runView.judge.soFar, { count: 2 }));
    const failed = drawn("en", { previousAttempts: [{ code: "JUDGE_FAILED", message: "x", votes: [vote("ready", "Said before it broke")] }] }, { status: "waiting", branch: null });
    expect(text(failed)).toContain("Answers so far: 1");
    expect(failed).toContain("Said before it broke");
  });

  it("[TC-PDWEB-435] says nothing of a judge that asked once, and survives what is no list of answers", () => {
    expect(count(drawn("en", { choice: "ready", reason: "x" }), "workflow-judge-votes")).toBe(0);
    for (const votes of ["x", [], [null, { choice: 3 }], {}]) expect(judgeVotes({ choice: "ready", votes }, en.workflows.runView.judge)).toBeNull();
  });
});
