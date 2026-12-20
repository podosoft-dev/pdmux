import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { lostAnswerLines } from "../src/lib/workflows/exec-lost";
import { replaceNode } from "../src/lib/workflows/graph";
import { configWith, nodeFields } from "../src/lib/workflows/node-form";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = "2026-12-18T01:00:00.000Z";
const LOST = [{ attempt: 1, at, reason: "silent" }, { attempt: 2, at: "2026-12-18T01:20:00.000Z", reason: "no-result" }];
const time = (iso: string): string => `<${iso.slice(11, 16)}>`;

function stepOf(changed: Partial<WorkflowStepView>): WorkflowStepView {
  return {
    id: "s", nodeId: "job", nodeType: "host.exec", status: "succeeded", attempt: 2, branch: null, code: null, message: null, output: { exitCode: 0, lostAnswers: LOST },
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: at, startedAt: at, finishedAt: at, ...changed,
  };
}
function drawn(changed: Partial<WorkflowStepView>): string {
  return render(RunStepDetail, { props: { step: stepOf(changed), node: null, session: null, now: Date.parse(at) } }).body;
}
const count = (body: string, testId: string): number => body.split(`data-testid="${testId}"`).length - 1;

describe("[TC-PDAUTO-415] the editor's switch for a command that may run again", () => {
  it("is a setting of a command and of nothing else, and turning it on puts it in the definition", () => {
    expect(nodeFields("host.exec").filter((field) => field.name === "retryLost").map((field) => field.widget)).toEqual(["switch"]);
    expect(nodeFields("agent.judge").some((field) => field.name === "retryLost")).toBe(false);
    const position = { x: 0, y: 0 };
    const definition = {
      schema: WORKFLOW_SCHEMA, name: "Lost", inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position }, { id: "job", type: "host.exec", config: { hostId: "11111111-1111-4111-8111-111111111111", command: "check" }, position }],
      edges: [{ id: "e0", from: "start", to: "job", when: "success" }],
    } as unknown as WorkflowDefinition;
    const job = definition.nodes[1]!;
    const changed = replaceNode(definition, "job", { ...job, config: configWith(job.type, job.config, "retryLost", true) });
    const saved = parseWorkflow(changed);
    expect(saved.ok && saved.definition.nodes[1]?.config.retryLost).toBe(true);
  });

  it("says in both languages that the command may run twice and that the retry settings decide how often", () => {
    const words = (catalog: typeof english): { label: string; hint: string } => ({ label: catalog.workflows.fields.retryLost, hint: `${catalog.workflows.fieldHints.retryLost} ${catalog.workflows.fieldRules.retryLost}` });
    const en = words(english);
    const ko = words(korean as unknown as typeof english);
    expect(en.hint).toMatch(/the command may run twice/);
    expect(en.hint).toMatch(/retry settings say/);
    expect(en.hint).toMatch(/Off: the run waits for a person/);
    expect(ko.hint).toMatch(/\uB450 \uBC88 \uC2E4\uD589\uB420 \uC218/);
    expect(ko.hint).toMatch(/\uC7AC\uC2DC\uB3C4 \uC124\uC815/);
    expect([ko.label === en.label, ko.hint === en.hint]).toEqual([false, false]);
  });
});

describe("[TC-PDAUTO-416] the run page says which attempts lost their answer", () => {
  it.each([["en", english], ["ko", korean as unknown as typeof english]] as const)("in a sentence each, with the attempt, the time and why, without the engine's words (%s)", (_locale, catalog) => {
    const lines = lostAnswerLines("host.exec", { lostAnswers: LOST }, catalog.workflows.runView.lostAnswer, time);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("<01:00>");
    expect(lines[1]).toContain("<01:20>");
    expect([lines[0]!.includes("1"), lines[1]!.includes("2")]).toEqual([true, true]);
    expect(lines[0]!.replace("<01:00>", "").replace("1", "")).not.toBe(lines[1]!.replace("<01:20>", "").replace("2", ""));
    for (const line of lines) expect(line).not.toMatch(/[{}]|no-result|\bsilent\b|EXEC_/);
  });

  it("draws them once, and lists no raw row of them", () => {
    const body = drawn({});
    expect(count(body, "workflow-step-lost")).toBe(2);
    expect(body).not.toMatch(/lostAnswers|no-result/);
    expect(count(drawn({ output: { exitCode: 0 } }), "workflow-step-lost")).toBe(0);
    // Stored data of another shape draws nothing and breaks nothing.
    expect(count(drawn({ output: { lostAnswers: [null, "x", { attempt: "1", at }] } }), "workflow-step-lost")).toBe(0);
  });

  it("tells a person to look at the host only when the step waits for them", () => {
    const lost = { code: "EXEC_UNCONFIRMED", message: "The agent went silent while the command ran", output: { lostAnswers: LOST } };
    // ⚠ IN LINE AGAIN, A STEP HAS NO START: the engine empties it, and that is when the code and the sentence would be shown.
    const inLine = { ...lost, status: "queued", startedAt: null } as const;
    expect(count(drawn(inLine), "workflow-step-message")).toBe(0);
    for (const status of ["running", "waiting"] as const) expect(count(drawn({ ...lost, status }), "workflow-step-message")).toBe(0);
    expect(count(drawn({ ...lost, status: "needs-attention" }), "workflow-step-message")).toBe(1);
    // The step's line in the run's list says the same.
    const line = (step: Partial<WorkflowStepView>): string => render(RunTimeline, { props: { steps: [stepOf({ ...lost, ...step })], definition: null, now: Date.parse(at), selected: null, onSelect: () => undefined } }).body;
    const unconfirmed = english.workflows.runView.codes.EXEC_UNCONFIRMED.slice(0, 20);
    expect([line(inLine).includes(unconfirmed), line({ status: "needs-attention" }).includes(unconfirmed)]).toEqual([false, true]);
    // Another failure between the attempts is still said.
    expect(count(drawn({ ...inLine, code: "HOST_OFFLINE", message: "Not connected" }), "workflow-step-message")).toBe(1);
  });
});
