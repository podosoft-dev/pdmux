import { edgeConditions, parseWorkflow, TASK_NUDGE_DEFAULT, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import NodePalette from "../src/lib/workflows/components/node-palette.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { addNode, type NodeWords } from "../src/lib/workflows/graph";
import { nodeIcon } from "../src/lib/workflows/node-icons";
import { configWith, edgeConditionLabel, nodeFields, nodeSummary } from "../src/lib/workflows/node-form";
import { engineOutputKey } from "../src/lib/workflows/engine-output-keys";
import { shownOutputKey, taskActions, taskActionText, taskOutcomeText } from "../src/lib/workflows/task-view";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };
const PROMPT = "Fix the bug. Write DONE, BLOCKED or REVIEW on the first line of {{ task.resultPath }}";

function flow(config: Record<string, unknown>): WorkflowDefinition {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Task",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "pick", type: "session.pick", config: { want: "idle" }, position: at },
      { id: "task", type: "agent.task", config, position: at },
    ],
    edges: [
      { id: "e1", from: "start", to: "pick", when: "success" },
      { id: "e2", from: "pick", to: "task", when: "success" },
    ],
  };
}

const wordsIn = (catalogue: typeof english): NodeWords => ({
  approve: catalogue.workflows.sheet.defaultApprove,
  reject: catalogue.workflows.sheet.defaultReject,
  yes: catalogue.workflows.sheet.defaultJudgeYes,
  no: catalogue.workflows.sheet.defaultJudgeNo,
  taskNudge: catalogue.workflows.sheet.defaultTaskNudge,
});

function step(output: Record<string, unknown> | null, extra: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    id: "s1", nodeId: "task", nodeType: "agent.task", status: "succeeded", attempt: 1, branch: "done", code: null, message: null, output,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-14T01:00:00.000Z",
    startedAt: "2026-12-14T01:00:00.000Z", finishedAt: "2026-12-14T01:05:00.000Z", ...extra,
  };
}

const ACTIONS = [
  { what: "prompt", at: "2026-12-14T01:00:01.000Z", outcome: "sent" },
  { what: "turn", at: "2026-12-14T01:02:00.000Z", outcome: "idle" },
  { what: "read", at: "2026-12-14T01:02:01.000Z", outcome: "no-result", reason: "missing" },
  { what: "nudge", at: "2026-12-14T01:02:02.000Z", outcome: "sent" },
  { what: "turn", at: "2026-12-14T01:03:00.000Z", outcome: "idle" },
  { what: "read", at: "2026-12-14T01:03:01.000Z", outcome: "done" },
];

describe("[TC-PDWEB-197] the add menu offers a task, and a new one starts from a result read by its first line", () => {
  it("lists the kind with its icon, and gives a new task two outcomes and the reminder in the editor's language", () => {
    const offered = [...render(NodePalette, { props: { onPick: () => undefined } }).body.matchAll(/data-node-type="([^"]+)"/g)].map((match) => match[1]);
    expect(offered).toContain("agent.task");
    expect(nodeIcon("agent.task")).not.toBe(nodeIcon("agent.prompt"));

    const picked = flow({});
    const korean_ = addNode({ ...picked, nodes: picked.nodes.filter((node) => node.id !== "task"), edges: picked.edges.filter((edge) => edge.to !== "task") }, "agent.task", { position: at, after: "pick", words: wordsIn(korean) });
    const added = korean_.definition.nodes.find((node) => node.id === korean_.id)!;
    expect(added.config).toEqual({ questions: { by: "ai" }, result: "line", outcomes: [{ name: "done", pattern: "^DONE\\b" }, { name: "blocked", pattern: "^BLOCKED\\b" }], nudge: korean.workflows.sheet.defaultTaskNudge });
    expect(korean.workflows.sheet.defaultTaskNudge).toContain("{{ task.resultPath }}");
    expect(english.workflows.sheet.defaultTaskNudge).toBe(TASK_NUDGE_DEFAULT);
    // The prompt is the task, and stays for its author to write: the only thing the new node lacks.
    const parsed = parseWorkflow(korean_.definition);
    expect(parsed.ok ? [] : parsed.issues.map((issue) => `${issue.path} ${issue.code}`)).toEqual([`nodes[2].config.text FIELD_REQUIRED`]);
    expect(nodeSummary({ ...added, config: { ...added.config, text: "Fix\nit" } }, english.workflows)).toBe("Fix it");
  });
});

describe("[TC-PDWEB-198] the task's form shows the result settings only for a task that reads one", () => {
  it("hides the outcomes and reminders without a result, and the JSON field for a first line", () => {
    const names = (config: Record<string, unknown>): string[] => nodeFields("agent.task", config).map((spec) => spec.name);
    expect(names({})).toEqual(["session", "text", "waitBackground", "result", "questions"]);
    expect(names({ result: "line" })).toEqual(["session", "text", "waitBackground", "result", "outcomes", "keepText", "nudges", "nudge", "folder", "maxBytes", "questions"]);
    expect(names({ result: "json" })).toContain("field");
    expect(nodeFields("agent.task", { result: "line" }).find((spec) => spec.name === "outcomes")?.widget).toBe("outcomes");
  });

  it("clears what a change of format leaves meaningless, so no hidden field is refused at save", () => {
    const full = { text: PROMPT, result: "json", field: "status", outcomes: [{ name: "done", pattern: "^done$" }], nudges: 2, keepText: true };
    expect(configWith("agent.task", full, "result", "line")).not.toHaveProperty("field");
    const cleared = configWith("agent.task", full, "result", undefined);
    expect(cleared).toEqual({ text: PROMPT });
    // Left: the prompt still names a file nothing reads, which is the person's to reword.
    const parsed = parseWorkflow(flow(cleared));
    expect(parsed.ok ? [] : parsed.issues.map((issue) => issue.code)).toEqual(["TEMPLATE_TASK_OUTSIDE"]);
  });
});

describe("[TC-PDWEB-199] the card shows a task's outcomes as its branches, by the names its author gave", () => {
  it("offers the outcomes, no result and the wait's branches, and reads an outcome as its own name", () => {
    const node = { type: "agent.task", config: { text: PROMPT, result: "line", outcomes: [{ name: "done", pattern: "^DONE" }, { name: "review", pattern: "^REVIEW" }] } };
    expect(edgeConditions(node)).toEqual(["success", "failure", "done", "review", "no-result", "waiting", "interrupted", "intervened"]);
    // `done` is a repeat group's "When done" in the catalogue; on a task it is the author's word.
    expect(edgeConditionLabel(node, "done", english.workflows)).toBe("done");
    expect(edgeConditionLabel({ type: "repeat", config: { max: 2 } }, "done", english.workflows)).toBe(english.workflows.conditions.done);
    expect(edgeConditionLabel(node, "no-result", english.workflows)).toBe("When there is no result");
    expect(edgeConditionLabel(node, "no-result", korean.workflows)).toBe(korean.workflows.conditions["no-result"]);
    expect(edgeConditionLabel(node, "waiting", english.workflows)).toBe(english.workflows.conditions.waiting);
  });
});

describe("[TC-PDWEB-200] a run lists what a task did under its step, not as steps", () => {
  it("draws each action as a sub-entry, in order, in words", () => {
    const body = render(RunTimeline, { props: { steps: [step({ outcome: "done", actions: ACTIONS })], definition: null, selected: null, now: Date.parse("2026-12-14T01:10:00Z"), onSelect: () => undefined } }).body;
    expect(body.match(/data-testid="workflow-timeline-entry"/g)).toHaveLength(1);
    expect([...body.matchAll(/data-testid="workflow-timeline-action" data-what="([a-z]+)"/g)].map((match) => match[1])).toEqual(["prompt", "turn", "read", "nudge", "turn", "read"]);
    expect(body).toContain("No result: the file was not there");
    expect(body).toContain("Result read: done");
    expect(body).toContain("Reminder sent");
  });

  it("reads nothing but well-shaped actions of a task, and a failed turn's code after its words", () => {
    expect(taskActions("agent.prompt", { actions: ACTIONS })).toEqual([]);
    expect(taskActions("agent.task", { actions: [...ACTIONS, { what: "shell", at: "x", outcome: "y" }, { what: "turn", outcome: "idle" }, null, "read"] })).toHaveLength(ACTIONS.length);
    const turn = taskActionText({ what: "turn", at: "", outcome: "WAIT_TIMEOUT" }, english.workflows);
    expect(turn.startsWith("WAIT_TIMEOUT")).toBe(false);
    expect(turn).toContain("WAIT_TIMEOUT");
    // An outcome an author named like a cause is still an outcome.
    expect(taskActionText({ what: "read", at: "", outcome: "empty" }, english.workflows)).toBe("Result read: empty");
    expect(taskActionText({ what: "read", at: "", outcome: "no-result", reason: "empty" }, english.workflows)).toBe("No result: the file was empty");
    expect(taskActionText({ what: "read", at: "", outcome: "no-result" }, english.workflows)).toBe("No result: the reason was not recorded");
  });
});

describe("[TC-PDWEB-201] a finished task says what it came to in one sentence", () => {
  it("names the outcome and what matched, or why there was none and the reminders it sent", () => {
    expect(taskOutcomeText("agent.task", "done", { outcome: "done", value: "DONE all good", nudges: 0 }, english.workflows)).toBe("Outcome: done, from “DONE all good”.");
    expect(taskOutcomeText("agent.task", "no-result", { outcome: null, reason: "no-match", value: "MAYBE", nudges: 2 }, english.workflows)).toBe("No result: no outcome matched. Reminders sent: 2.");
    expect(taskOutcomeText("agent.task", "no-result", { outcome: null, reason: "something-new" }, english.workflows)).toBe("No result: the reason was not recorded.");
    expect(taskOutcomeText("agent.task", "waiting", { outcome: null, ask: "Proceed?" }, english.workflows)).toBeNull();
    expect(taskOutcomeText("agent.task", null, { phase: "turn" }, english.workflows)).toBeNull();
    expect(taskOutcomeText("agent.prompt", "success", { outcome: "done" }, english.workflows)).toBeNull();
    const ko = korean.workflows.runView.task;
    expect(taskOutcomeText("agent.task", "no-result", { outcome: null, reason: "missing", nudges: 1 }, korean.workflows)).toBe(
      `${ko.noResult.replace("{reason}", ko.reasons.missing)} ${ko.afterNudges.replace("{count}", "1")}`,
    );
  });

  it("keeps the task's working state out of the output it shows, and every other step's output in", () => {
    // Listed by the timeline (`shownOutputKey`) or the engine's own (`engineOutputKey`): neither is listed as output.
    const listed = (type: string, key: string): boolean => shownOutputKey(type, key) && !engineOutputKey(type, key);
    expect(["actions", "phase", "doneAt", "sawWork"].filter((key) => listed("agent.task", key))).toEqual([]);
    expect(["outcome", "value", "path", "nudges", "text"].every((key) => listed("agent.task", key))).toBe(true);
    // A wait's `sawWork` is the engine's own too.
    expect(listed("agent.wait", "sawWork")).toBe(false);
  });
});

describe("[TC-PDWEB-202] every check and every word of a task is in both languages", () => {
  it("has words for each problem the parser names on a task, each cause, each turn and each label", () => {
    const codes = ["TASK_OUTCOME_NAME", "TASK_PATTERN_INVALID", "TASK_RESULT_UNSET", "TASK_FOLDER_INVALID", "TASK_PATH_UNNAMED", "TEMPLATE_TASK_OUTSIDE"] as const;
    for (const catalogue of [english, korean]) {
      const copy = catalogue.workflows;
      for (const code of codes) expect(copy.issues[code], code).toBeTruthy();
      for (const reason of ["missing", "not-file", "empty", "too-large", "unreadable", "not-text", "not-json", "no-field", "no-match", "unknown"] as const) expect(copy.runView.task.reasons[reason], reason).toBeTruthy();
      for (const field of nodeFields("agent.task", { result: "json" })) {
        if (field.name !== "session") expect(copy.typeFields["agent.task"][field.name as keyof (typeof copy.typeFields)["agent.task"]], field.name).toBeTruthy();
      }
      expect(copy.values.result.line && copy.values.result.json).toBeTruthy();
      expect(copy.typeFieldRules["agent.task"].text).toContain("{{ task.resultPath }}");
    }
    const refused = parseWorkflow(flow({ text: "Do it", result: "line", outcomes: [{ name: "idle", pattern: "(a+)+" }], folder: ".cache/pdmux" }));
    expect(refused.ok).toBe(false);
    if (!refused.ok) for (const issue of refused.issues) expect(english.workflows.issues[issue.code as keyof typeof english.workflows.issues], issue.code).toBeTruthy();
  });
});
