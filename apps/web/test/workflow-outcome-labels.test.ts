import { outcomeNameLabel, parseWorkflow, taskOutcomes } from "@pdmux/core";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { outcomeLabelIn, outcomeLanguages, withOutcomeLabel } from "../src/lib/workflows/outcome-labels";
import { toFlowEdges } from "../src/lib/workflows/canvas-model";
import { ANY_SCOPE, defaultBranchLabel } from "../src/lib/workflows/defaults";
import { indexIssues } from "../src/lib/workflows/graph";
import { edgeConditionLabel } from "../src/lib/workflows/node-form";
import { workflowTemplate } from "../src/lib/workflows/templates";
import { stepActionText, stepOutcomeText, taskActionText, taskOutcomeText } from "../src/lib/workflows/task-view";
import { branchChoices, visitBranchText } from "../src/lib/workflows/trace-view";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const exec = { type: "host.exec", config: { command: "p", outcomes: [{ name: "stale", when: { exit: 2 }, labels: { ko: "ko-old" } }, { name: "ahead", when: { exit: 3 } }] } } as const;
const task = { type: "agent.task", config: { result: "line", outcomes: [{ name: "done", pattern: "^D", labels: { ko: "ko-finished" } }, { name: "blocked", pattern: "^B" }] } } as const;
const words = (config: unknown) => (locale: string) => (name: string) => outcomeNameLabel(config, name, locale);

describe("[TC-PDWEB-341] every screen that draws an outcome's name draws its label in that language, and the name in a language without one", () => {
  it("the canvas edge label and the node panel's line list (one function) read the label of a command's and a task's outcome", () => {
    expect(edgeConditionLabel(exec, "stale", korean.workflows as never, "ko")).toBe("ko-old");
    expect(edgeConditionLabel(exec, "stale", english.workflows as never, "en")).toBe("stale");
    expect(edgeConditionLabel(exec, "ahead", korean.workflows as never, "ko")).toBe("ahead");
    expect(edgeConditionLabel(task, "done", korean.workflows as never, "ko")).toBe("ko-finished");
    expect(edgeConditionLabel(task, "done", english.workflows as never, "ja")).toBe("done");
    // The built-in branches keep the catalogue's words.
    expect(edgeConditionLabel(exec, "failure", korean.workflows as never, "ko")).toBe((korean.workflows.conditions as Record<string, string>).failure);
  });

  it("the run's step panel and timeline say the label of the outcome a command or a task gave", () => {
    const copy = korean.workflows as never;
    const said = taskOutcomeText("host.exec", "stale", { outcome: "stale", values: {} }, copy, words(exec.config)("ko"));
    expect(said).toContain("ko-old");
    expect(said).not.toContain("stale");
    expect(taskOutcomeText("host.exec", "stale", { outcome: "stale", values: {} }, english.workflows as never, words(exec.config)("en"))).toContain("stale");
    expect(taskOutcomeText("agent.task", "done", { outcome: "done", value: "DONE ok" }, copy, words(task.config)("ko"))).toContain("ko-finished");
    expect(taskActionText({ what: "read", at: "2026-12-15T00:00:00Z", outcome: "done" }, copy, words(task.config)("ko"))).toContain("ko-finished");
    expect(taskActionText({ what: "read", at: "2026-12-15T00:00:00Z", outcome: "done" }, copy)).toContain("done");
  });

  it("the trace's branch chooser lists the labels, and the value it hands the trace stays the name", () => {
    const definition = { nodes: [{ id: "probe", ...exec }], edges: [{ id: "e1", from: "probe", to: "x", when: "stale" }] };
    const choices = branchChoices(definition as never, "probe", korean.workflows as never, "ko");
    expect(choices.find((choice) => choice.value === "stale")?.label).toBe("ko-old");
    expect(branchChoices(definition as never, "probe", english.workflows as never, "en").find((choice) => choice.value === "stale")?.label).toBe("stale");
  });
});

describe("[TC-PDWEB-342] the editor writes an outcome's labels as it writes an approval option's, and the gallery template ships them", () => {
  const rows = [{ name: "done", pattern: "^D", labels: { ko: "ko-finished", ja: "ja-complete" } }, { name: "blocked", pattern: "^B" }];

  it("sets, clears and keeps labels, and lists the app's languages and any other already written", () => {
    expect(outcomeLabelIn(rows[0]!, "ko")).toBe("ko-finished");
    expect(outcomeLabelIn(rows[1]!, "ko")).toBe("");
    expect(withOutcomeLabel(rows[1]!, "ko", "ko-stuck")).toEqual({ name: "blocked", pattern: "^B", labels: { ko: "ko-stuck" } });
    // A cleared box removes the label, and the last one the entry, so the name shows.
    expect(withOutcomeLabel({ name: "a", labels: { ko: "x" } }, "ko", "")).toEqual({ name: "a" });
    expect(withOutcomeLabel(rows[0]!, "ko", "")).toEqual({ name: "done", pattern: "^D", labels: { ja: "ja-complete" } });
    expect(outcomeLanguages(rows, ["en", "ko"])).toEqual(["en", "ko", "ja"]);
  });

  it("the gallery's issue template carries Korean labels when made on a Korean screen, and none on an English one", () => {
    const korean2 = workflowTemplate("issueEndToEnd", korean.workflows.templates as never, "ko");
    const kept = parseWorkflow(korean2);
    expect(kept.ok ? [] : kept.issues).toEqual([]);
    const labels = (definition: typeof korean2, id: string) => taskOutcomes(definition.nodes.find((node) => node.id === id)!.config).map((outcome) => [outcome.name, outcome.labels?.ko ?? null]);
    expect(labels(korean2, "work")).toEqual([["done", korean.workflows.templates.issueEndToEnd.outcomeDone], ["blocked", korean.workflows.templates.issueEndToEnd.outcomeBlocked]]);
    expect(labels(korean2, "ship")).toEqual([["pushed", korean.workflows.templates.issueEndToEnd.outcomePushed]]);
    const plain = workflowTemplate("issueEndToEnd", english.workflows.templates as never, "en");
    expect(labels(plain, "work")).toEqual([["done", null], ["blocked", null]]);
  });
});

/** The gallery's issue template as a Korean screen makes it, and the words a reader of each language should see. */
const madeInKorean = workflowTemplate("issueEndToEnd", korean.workflows.templates as never, "ko");
const labelled = korean.workflows.templates.issueEndToEnd;
const ko = korean.workflows as never;
const en = english.workflows as never;
const nodeOf = (id: string) => madeInKorean.nodes.find((node) => node.id === id)!;

describe("[TC-PDWEB-343] a repeat group's line for an outcome a step inside it passes on reads as that step's label", () => {
  it("the canvas line and its menu read the inner task's label; the group's own branches keep the catalogue's words", () => {
    const line = toFlowEdges(madeInKorean, indexIssues([]), ko, [], "ko").find((edge) => edge.id === "e12");
    expect(line?.data?.label).toBe(labelled.outcomeBlocked);
    expect(line?.data?.conditions.find((condition) => condition.id === "blocked")?.label).toBe(labelled.outcomeBlocked);
    const tries = nodeOf("tries");
    expect(edgeConditionLabel(tries, "blocked", ko, "ko", madeInKorean)).toBe(labelled.outcomeBlocked);
    expect(edgeConditionLabel(tries, "blocked", en, "en", madeInKorean)).toBe("blocked");
    // `done` is the group's own "every pass ran its course", not the task's outcome of that name.
    expect(edgeConditionLabel(tries, "done", ko, "ko", madeInKorean)).toBe(korean.workflows.conditions.done);
    expect(edgeConditionLabel(tries, "exhausted", ko, "ko", madeInKorean)).toBe(korean.workflows.conditions.exhausted);
    // A branch a step inside has of its own, unlabelled, reads as before.
    expect(edgeConditionLabel(tries, "no-record", ko, "ko", madeInKorean)).toBe(korean.workflows.conditions["no-record"]);
  });

  it("the trace's chooser lists the group's passed-on outcome by its label, and the trace's path says it the same way", () => {
    const choices = branchChoices(madeInKorean, "tries", ko, "ko");
    expect(choices.find((choice) => choice.value === "blocked")?.label).toBe(labelled.outcomeBlocked);
    expect(visitBranchText(madeInKorean, { nodeId: "tries", branch: "blocked" }, ko, "ko")).toBe(fmtBranch(labelled.outcomeBlocked));
    expect(visitBranchText(madeInKorean, { nodeId: "tries", branch: "blocked" }, en, "en")).toBe(english.workflows.trace.branch.replace("{branch}", "blocked"));
  });
});

describe("[TC-PDWEB-344] a default branch in the workflow's settings reads as the label of the step that names it", () => {
  it("an outcome of the second task, of a step inside a repeat group, and for every step, reads as its label", () => {
    expect(defaultBranchLabel(madeInKorean, "agent.task", "pushed", ko, "ko")).toBe(labelled.outcomePushed);
    expect(defaultBranchLabel(madeInKorean, "agent.task", "blocked", ko, "ko")).toBe(labelled.outcomeBlocked);
    expect(defaultBranchLabel(madeInKorean, "repeat", "blocked", ko, "ko")).toBe(labelled.outcomeBlocked);
    expect(defaultBranchLabel(madeInKorean, ANY_SCOPE, "pushed", ko, "ko")).toBe(labelled.outcomePushed);
    expect(defaultBranchLabel(madeInKorean, "agent.task", "pushed", en, "en")).toBe("pushed");
  });

  it("an approval's answer and the built-in branches read as they did", () => {
    expect(defaultBranchLabel(madeInKorean, "approval", "push", ko, "ko")).toBe(labelled.push);
    expect(defaultBranchLabel(madeInKorean, "agent.task", "failure", ko, "ko")).toBe(korean.workflows.conditions.failure);
    expect(defaultBranchLabel(madeInKorean, ANY_SCOPE, "failure", ko, "ko")).toBe(korean.workflows.conditions.failure);
    expect(defaultBranchLabel(madeInKorean, "repeat", "done", ko, "ko")).toBe(korean.workflows.conditions.done);
  });
});

describe("[TC-PDWEB-345] the run's step panel, its timeline and the trace's path read an outcome through its step's labels", () => {
  it("the step panel's sentence and the timeline's sub-entry say the label of the step the run is on", () => {
    const ship = nodeOf("ship");
    const step = { nodeType: "agent.task", branch: "pushed", output: { outcome: "pushed", value: "https://example.com/pull/1" } };
    expect(stepOutcomeText(step, ship, ko, "ko")).toContain(labelled.outcomePushed);
    expect(stepOutcomeText(step, ship, en, "en")).toContain("pushed");
    expect(stepActionText({ what: "read", at: "2026-12-15T00:00:00Z", outcome: "pushed" }, ship, ko, "ko")).toContain(labelled.outcomePushed);
  });

  it("a visit on the trace's path says the label of a task's own outcome", () => {
    expect(visitBranchText(madeInKorean, { nodeId: "ship", branch: "pushed" }, ko, "ko")).toBe(fmtBranch(labelled.outcomePushed));
    expect(visitBranchText(madeInKorean, { nodeId: "ship", branch: null }, ko, "ko")).toBe(korean.workflows.trace.branchOrdinary);
  });
});

function fmtBranch(branch: string): string {
  return korean.workflows.trace.branch.replace("{branch}", branch);
}

describe("[TC-PDWEB-500] a step's sentences say the built-in branches in the reader's words, never as their ids", () => {
  const given = (branch: string | null) => ({ nodeType: "host.exec", branch, output: { outcome: "stale", values: {}, unconnected: true } });
  const sentence = (copy: typeof korean, branch: string | null): string => stepOutcomeText(given(branch), exec, copy.workflows as never, copy === korean ? "ko" : "en") ?? "";

  it.each([["success", "success"], ["failure", "failure"], [null, "failure"]] as const)("a command whose outcome no line left says the branch %s as its line on the graph does", (branch, id) => {
    for (const copy of [korean, english]) {
      const said = sentence(copy, branch);
      expect(said).toContain(copy.workflows.conditions[id]);
      expect(said).not.toMatch(/\b(?:success|failure)\b(?!”)/u);
      expect(said).not.toContain("{");
    }
    expect(sentence(korean, branch)).not.toContain(id);
  });

  it("a turn that failed without a code says only that it did not finish", () => {
    const turn = (copy: typeof korean) => taskActionText({ what: "turn", at: "2026-12-19T00:00:00Z", outcome: "failed" }, copy.workflows as never);
    for (const copy of [korean, english]) expect(turn(copy)).toBe(copy.workflows.runView.task.turnUnfinished);
    expect(turn(english)).toBe("The turn did not finish");
    expect(turn(korean)).not.toContain("failed");
    // A recorded code still follows the words.
    expect(taskActionText({ what: "turn", at: "2026-12-19T00:00:00Z", outcome: "WAIT_TIMEOUT" }, ko)).toBe(korean.workflows.runView.task.turnFailed.replace("{code}", "WAIT_TIMEOUT"));
  });
});

describe("[TC-PDWEB-502] an answer a person or a judge gives reads as its label wherever the editor names it", () => {
  const ask = (id: string, options: unknown[], group?: string) => ({ id, type: "approval", ...(group ? { group } : {}), config: { title: "T", options } });
  const graph = { nodes: [
    { id: "loop", type: "repeat", config: { max: 3 } },
    ask("inner", [{ id: "go", label: "Go on" }, { id: "stop", label: "Stop the fix", labels: { ko: "ko-stop" } }], "loop"),
    { id: "judge", type: "agent.judge", group: "loop", config: { choices: [{ id: "redo", label: "Do it again" }, { id: "bare" }] } },
    ask("outer", [{ id: "later", label: "Do it later" }]),
  ], edges: [] } as never;
  const loop = { id: "loop", type: "repeat", config: { max: 3 } } as const;
  const en = english.workflows as never;

  it("a repeat group's line for an answer given inside it reads as that answer's label", () => {
    expect(edgeConditionLabel(loop, "stop", en, "en", graph)).toBe("Stop the fix");
    expect(edgeConditionLabel(loop, "stop", korean.workflows as never, "ko", graph)).toBe("ko-stop");
    expect(edgeConditionLabel(loop, "redo", en, "en", graph)).toBe("Do it again");
    // Nobody named it, and the group's own ends keep the catalogue's words.
    expect(edgeConditionLabel(loop, "bare", en, "en", graph)).toBe("bare");
    expect(edgeConditionLabel(loop, "done", en, "en", graph)).toBe((english.workflows.conditions as Record<string, string>).done);
  });

  it("a trace says how a visit ended in the words of the line it took", () => {
    const said = (nodeId: string, branch: string, copy: never, locale: string) => visitBranchText(graph, { nodeId, branch }, copy, locale);
    const line = (words: typeof english.workflows, branch: string) => words.trace.branch.replace("{branch}", branch);
    expect(said("outer", "later", en, "en")).toBe(line(english.workflows, "Do it later"));
    expect(said("loop", "stop", korean.workflows as never, "ko")).toBe(line(korean.workflows as never, "ko-stop"));
    expect(said("judge", "redo", en, "en")).toBe(line(english.workflows, "Do it again"));
    expect(said("outer", "failure", en, "en")).toBe(line(english.workflows, (english.workflows.conditions as Record<string, string>).failure!));
  });

  it("a default branch for every approval reads an answer from whichever approval offers it, not only the first", () => {
    expect(["go", "stop", "later"].map((branch) => defaultBranchLabel(graph, "approval", branch, en, "en"))).toEqual(["Go on", "Stop the fix", "Do it later"]);
  });
});
