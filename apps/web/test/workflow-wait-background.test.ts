/**
 * `waitBackground` on the screens: what the run page says of a step that waits for an AI CLI's
 * background work, and where the editor puts the setting. What the step does with it is
 * `apps/api/src/workflows/wait-background.spec.ts`.
 */
import { TASK_TYPE, parseWorkflow, waitBackground, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { backgroundWaitText } from "../src/lib/workflows/background-wait";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { addNode } from "../src/lib/workflows/graph";
import { CHOICE_DEFAULTS, choiceWritten, configWith, fieldLabel, nodeFields } from "../src/lib/workflows/node-form";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };
const WAITS = ["agent.wait", TASK_TYPE] as const;

function step(over: Partial<WorkflowStepView>): WorkflowStepView {
  return {
    id: "s1", nodeId: "wait", nodeType: "agent.wait", status: "waiting", attempt: 1, branch: null, code: null, message: null, output: null,
    hostId: null, waitingFor: "session", deadlineAt: null, decision: null, started: true, createdAt: "2026-12-16T01:00:00.000Z",
    startedAt: "2026-12-16T01:00:00.000Z", finishedAt: null, ...over,
  };
}
const node = (wait?: string, type = "agent.wait") => ({ id: "wait", type, config: wait ? { waitBackground: wait } : {}, position: at });
const left = (agents: number, others = 0) => ({ background: { agents, others } });
const ended = (output: Record<string, unknown>): Partial<WorkflowStepView> => ({ status: "succeeded", branch: "idle", waitingFor: null, output: { state: "idle", ended: "stop", ...output } });

describe("[TC-PDWEB-473] a step that waits for background work says so, and says when the host did not tell", () => {
  const words = english.workflows.runView.background;

  it("[TC-PDWEB-473] counts what the step waits for, in both languages", () => {
    const held = step({ output: left(1, 2) });
    expect(backgroundWaitText(held, node("agents"), english.workflows)).toBe(words.waiting.replace("{count}", "1"));
    expect(backgroundWaitText(held, node("all"), english.workflows)).toBe(words.waiting.replace("{count}", "3"));
    const ko = backgroundWaitText(held, node("all"), korean.workflows);
    expect(ko).toContain("3");
    expect(ko).not.toContain("{count}");
    expect(ko).not.toBe(backgroundWaitText(held, node("all"), english.workflows));
    // Only commands are left and the step does not wait for them, or the turn still runs.
    expect(backgroundWaitText(step({ output: left(0, 2) }), node("agents"), english.workflows)).toBeNull();
    expect(backgroundWaitText(step({ output: { sawWork: true } }), node("agents"), english.workflows)).toBeNull();
  });

  it("[TC-PDWEB-473] says that the host did not tell, only where the step would have waited", () => {
    const unsaid = step(ended({ background: null }));
    expect(backgroundWaitText(unsaid, node("agents"), english.workflows)).toBe(words.unknown);
    expect(backgroundWaitText(unsaid, node(), english.workflows)).toBe(words.unknown);
    expect(backgroundWaitText(unsaid, node("none"), english.workflows)).toBeNull();
    expect(backgroundWaitText(unsaid, node(undefined, "agent.start"), english.workflows)).toBeNull();
    // A step that ended before the server kept the counts says nothing of them.
    expect(backgroundWaitText(step(ended({})), node(), english.workflows)).toBeNull();
    expect(backgroundWaitText(step(ended(left(0))), node("agents"), english.workflows)).toBeNull();
    for (const over of [
      { branch: "waiting", output: { state: "waiting", background: null } },
      { branch: "intervened", output: { state: "idle", background: null } },
      { branch: "interrupted", output: { state: "idle", ended: "interrupt", background: null } },
    ]) expect(backgroundWaitText(step({ ...ended({}), ...over }), node("agents"), english.workflows), over.branch).toBeNull();
  });

  it("[TC-PDWEB-473] says what was still running when the time ran out", () => {
    const late = { status: "failed", code: "WAIT_TIMEOUT", waitingFor: null } as const;
    expect(backgroundWaitText(step({ ...late, output: left(2) }), node("agents"), english.workflows)).toBe(words.timedOut.replace("{count}", "2"));
    expect(backgroundWaitText(step({ ...late, output: null }), node("agents"), english.workflows)).toBeNull();
  });

  it("[TC-PDWEB-473] the step's detail shows it in place of the plain line, and no raw counts beside it", () => {
    const draw = (over: Partial<WorkflowStepView>, config?: string, type?: string): string =>
      render(RunStepDetail, { props: { step: step({ ...over, ...(type ? { nodeType: type } : {}) }), node: node(config, type), session: null, now: Date.parse("2026-12-16T01:10:00Z") } }).body;
    for (const type of WAITS) {
      const held = draw({ output: left(1) }, "agents", type);
      expect(held, type).toContain("Waiting for background work to finish (1 running).");
      expect(held, type).not.toContain('data-testid="workflow-step-waiting"');
      expect(held, type).not.toContain("&quot;agents&quot;");
      expect(draw({ output: { sawWork: true } }, "agents", type), type).not.toContain('data-testid="workflow-step-background"');
    }
    expect(draw({}, "agents")).toContain('data-testid="workflow-step-waiting"');
    expect(draw(ended({ background: null }), "agents")).toContain(words.unknown);
  });
});

describe("[TC-PDWEB-474] the editor shows waiting for subagents where nothing is written, and writes nothing", () => {
  const base: WorkflowDefinition = { schema: WORKFLOW_SCHEMA, name: "Q", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }], edges: [] };

  it("[TC-PDWEB-474] shows what a run does without it, and a new step has no value of its own", () => {
    expect(CHOICE_DEFAULTS.waitBackground).toBe(waitBackground({}));
    expect(waitBackground({})).toBe("agents");
    for (const type of WAITS) {
      const placed = addNode(base, type, { position: at, after: "start" });
      expect(placed.definition.nodes.find((candidate) => candidate.id === placed.id)?.config, type).not.toHaveProperty("waitBackground");
    }
  });

  it("[TC-PDWEB-474] choosing the shown default takes the value out, every other choice writes it", () => {
    const chosen = (value: string): unknown => configWith("agent.wait", { session: "pick", waitBackground: "all" }, "waitBackground", choiceWritten("waitBackground", value));
    expect(chosen("agents")).toEqual({ session: "pick" });
    expect(chosen("none")).toEqual({ session: "pick", waitBackground: "none" });
    // A choice that has no default of this kind keeps the value picked.
    expect(choiceWritten("result", "line")).toBe("line");
  });

  it("[TC-PDWEB-474] opening a stored step, changing something else and saving adds no value", () => {
    const stored: WorkflowDefinition = {
      ...base,
      nodes: [
        ...base.nodes,
        { id: "pick", type: "session.pick", config: { want: "idle" }, position: at },
        { id: "wait", type: "agent.wait", config: { session: "pick" }, position: at },
        { id: "task", type: TASK_TYPE, config: { session: "pick", text: "Tidy up" }, position: at },
      ],
      edges: [["start", "pick"], ["pick", "wait"], ["wait", "task"]].map(([from, to], index) => ({ id: `e${index}`, from: from!, to: to!, when: "success" })),
    };
    const before = JSON.stringify(stored);
    const editor = new WorkflowEditor(stored);
    for (const id of ["wait", "task"]) {
      editor.selected = id;
      const opened = editor.node(id)!;
      // What the panel draws its fields from.
      expect(nodeFields(opened.type, opened.config).map((spec) => spec.name)).toContain("waitBackground");
      expect(opened.config.waitBackground).toBeUndefined();
    }
    expect(editor.dirty).toBe(false);
    editor.apply({ ...editor.draft, nodes: editor.draft.nodes.map((candidate) => (candidate.id === "task" ? { ...candidate, config: configWith(TASK_TYPE, candidate.config, "text", "Tidy up the README") } : candidate)) });
    expect(JSON.stringify(editor.draft)).toBe(before.replace("Tidy up", "Tidy up the README"));
    const parsed = parseWorkflow(editor.draft);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(JSON.stringify(parsed.definition)).not.toContain("waitBackground");
  });

  it("[TC-PDWEB-474] the setting is a choice whose every value has words in both languages", () => {
    for (const catalog of [english, korean]) {
      for (const type of WAITS) {
        const field = nodeFields(type).find((spec) => spec.name === "waitBackground");
        expect(field?.widget).toBe("select");
        expect(field?.field).toMatchObject({ kind: "enum", values: Object.keys(catalog.workflows.values.waitBackground) });
        expect(fieldLabel(type, "waitBackground", catalog.workflows)).toBe(catalog.workflows.fields.waitBackground);
      }
    }
  });

  it("[TC-PDWEB-474] a value nobody defined is refused", () => {
    for (const value of ["default", "subagents", "", true]) {
      const parsed = parseWorkflow({ ...base, nodes: [...base.nodes, { id: "pick", type: "session.pick", config: { want: "idle" }, position: at }, { id: "wait", type: "agent.wait", config: { session: "pick", waitBackground: value }, position: at }], edges: [{ id: "e0", from: "start", to: "pick", when: "success" }, { id: "e1", from: "pick", to: "wait", when: "success" }] });
      expect(parsed.ok, String(value)).toBe(false);
    }
  });
});
