import { WORKFLOW_NODE_TYPES } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import AiProgramDialog from "../src/lib/settings/ai-program-dialog.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { defaultConfig } from "../src/lib/workflows/graph";
import { fieldLabel, nodeFields, nodeSummary, paletteGroup } from "../src/lib/workflows/node-form";
import { NODE_ICONS } from "../src/lib/workflows/node-icons";
import { blankSpec, builtinSpec } from "../src/lib/workflows/programs";
import { stopLines } from "../src/lib/workflows/stop-view";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const lang = vi.hoisted(() => ({ locale: "en", messages: {} as unknown }));
vi.mock("$app/state", () => ({ page: { get data() { return lang; } } }));
lang.messages = english;

const CODES = ["STOP_ASKED", "STOP_ASKING", "STOP_BUSY", "STOP_DRAFT", "STOP_NOT_AI", "STOP_NO_COMMAND", "STOP_PROMPT_RETURNED", "STOP_QUESTION_REFUSED", "STOP_UNCONFIRMED"] as const;

function step(output: Record<string, unknown>, extra: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    id: "s-stop", nodeId: "stop", nodeType: "agent.stop", status: "succeeded", waitingFor: null, attempt: 0, branch: null, code: null, message: null, decision: null, deadlineAt: null,
    startedAt: "2026-12-16T09:00:00.000Z", finishedAt: "2026-12-16T09:00:04.000Z", output, ...extra,
  } as unknown as WorkflowStepView;
}

const ended = { program: "claude", interrupted: false, alreadyStopped: false, waitedMs: 4_000, sessionKey: "$1", sentAt: "2026-12-16T09:00:01.000Z" };
const detail = (view: WorkflowStepView): string => render(RunStepDetail, { props: { step: view, node: null, session: null, now: Date.parse("2026-12-16T09:01:00.000Z") } }).body;

describe("agent.stop in the editor", () => {
  it("[TC-PDWEB-440] is in the agent group with an icon, a session and the switch to stop its turn first", () => {
    expect(paletteGroup("agent.stop")).toBe("agent");
    expect(NODE_ICONS["agent.stop"]).toBeDefined();
    expect(defaultConfig("agent.stop")).toEqual({});
    expect(nodeFields("agent.stop").map((spec) => [spec.name, spec.widget])).toEqual([["session", "session"], ["interrupt", "switch"]]);
    expect(Object.keys(WORKFLOW_NODE_TYPES["agent.stop"]?.fields ?? {})).toEqual(["session", "interrupt"]);
    for (const copy of [english.workflows, korean.workflows]) {
      expect(copy.typeFields["agent.stop"].interrupt).toBe(fieldLabel("agent.stop", "interrupt", copy));
      expect(copy.typeFieldHints["agent.stop"].interrupt).not.toBe("");
    }
    expect(korean.workflows.typeFields["agent.stop"].interrupt).not.toBe(english.workflows.typeFields["agent.stop"].interrupt);
  });

  it("[TC-PDWEB-440] says on its card what it does with a CLI at work, in both languages", () => {
    const node = (config: Record<string, unknown>) => ({ id: "stop", type: "agent.stop", config, position: { x: 0, y: 0 } });
    for (const copy of [english.workflows, korean.workflows]) {
      const [waits, stops] = [nodeSummary(node({}), copy), nodeSummary(node({ interrupt: true }), copy)];
      expect(waits).toBe(copy.stopRun.summaryWait);
      expect(stops).toBe(copy.stopRun.summaryInterrupt);
      expect(waits).not.toBe(stops);
    }
  });
});

describe("agent.stop on the run page", () => {
  it("[TC-PDWEB-440] says what it did in sentences, and lists neither its own state nor what a sentence says", () => {
    expect(stopLines(step(ended), english.workflows.stopRun)).toEqual(["Ended Claude Code; the session is back at its shell."]);
    expect(stopLines(step({ ...ended, program: "mycli", interrupted: true }), korean.workflows.stopRun)).toEqual([
      korean.workflows.stopRun.interrupted,
      korean.workflows.stopRun.ended.replace("{program}", "mycli"),
    ]);
    expect(stopLines(step({ ...ended, program: null, alreadyStopped: true }), english.workflows.stopRun)).toEqual(["The session was already at its shell, so nothing was typed."]);
    // Never an end that was not seen: only the CLI it set out to end.
    expect(stopLines(step(ended, { status: "failed", code: "STOP_UNCONFIRMED" }), english.workflows.stopRun)).toEqual(["It set out to end Claude Code."]);
    expect(stopLines(step(ended, { status: "waiting" }), english.workflows.stopRun)).toEqual(["It set out to end Claude Code."]);
    const body = detail(step(ended));
    expect(body).toContain("Ended Claude Code; the session is back at its shell.");
    const rows = [...body.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((match) => match[1]);
    for (const key of ["alreadyStopped", "interrupted", "sentAt", "sessionKey", "phase", "after"]) expect(rows).not.toContain(key);
    const running = detail(step({ ...ended, phase: "leaving", after: 1 }, { status: "waiting", finishedAt: null }));
    for (const key of ["phase", "after"]) expect(running).not.toMatch(new RegExp(`<dt[^>]*>${key}</dt>`));
  });

  it.each(CODES)("[TC-PDWEB-440] %s is a sentence in both languages that does not lead with its code", (code) => {
    const [en, ko] = [english.workflows.runView.codes[code], korean.workflows.runView.codes[code]];
    expect(en).toMatch(/\.$/);
    expect(ko).toMatch(/\p{Script=Hangul}.*\.$/u);
    for (const text of [en, ko]) expect(text).not.toContain(code);
    expect(detail(step(ended, { status: "failed", code, message: "engine words" }))).toContain(en.replaceAll("'", "&#39;").slice(0, 20));
  });

  it("[TC-PDAUTO-285] says what the refused question was about in a sentence, and lists no raw tool row", () => {
    const refused = { interrupted: true, sentAt: null, sessionKey: "$1", refusedTool: "Bash" };
    const failed = { status: "failed", code: "STOP_QUESTION_REFUSED" } as const;
    for (const copy of [english.workflows.stopRun, korean.workflows.stopRun]) {
      expect(copy.refusedTool).toContain("{tool}");
      expect(stopLines(step(refused, failed), copy)).toEqual([copy.interrupted, copy.refusedTool.replace("{tool}", "Bash")]);
    }
    expect(stopLines(step(refused, failed), english.workflows.stopRun)[1]).toBe("The refused question asked whether it may use Bash.");
    // No tool named by the hook: the code's sentence alone says what happened.
    const { refusedTool: _named, ...unnamed } = refused;
    expect(stopLines(step(unnamed, failed), english.workflows.stopRun)).toEqual([english.workflows.stopRun.interrupted]);
    const body = detail(step(refused, failed));
    expect(body).toContain("The refused question asked whether it may use Bash.");
    expect([...body.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((match) => match[1])).not.toContain("refusedTool");
  });

  it("[TC-PDAUTO-296] names the CLI it set out to end in a sentence, and lists no raw program row", () => {
    const stopped = { program: "claude", interrupted: true, sentAt: null, sessionKey: "$1" };
    const unconfirmed = { status: "failed", code: "STOP_UNCONFIRMED" } as const;
    for (const copy of [english.workflows.stopRun, korean.workflows.stopRun]) {
      expect(copy.program).toContain("{program}");
      expect(stopLines(step(stopped, unconfirmed), copy)).toEqual([copy.program.replace("{program}", "Claude Code"), copy.interrupted]);
      // A program the step does not know is named as the host reported it.
      expect(stopLines(step({ ...stopped, program: "mycli", interrupted: false }, unconfirmed), copy)).toEqual([copy.program.replace("{program}", "mycli")]);
    }
    expect(stopLines(step(stopped, unconfirmed), english.workflows.stopRun)[0]).toBe("It set out to end Claude Code.");
    // An end it saw names the CLI once, in the end's sentence; a session already at its shell had none.
    expect(stopLines(step(ended), english.workflows.stopRun)).toEqual(["Ended Claude Code; the session is back at its shell."]);
    expect(stopLines(step({ ...ended, program: null, alreadyStopped: true }), english.workflows.stopRun)).toEqual([english.workflows.stopRun.alreadyStopped]);
    // A session already at its shell when the step looked: no CLI was ended, so none is named, though an earlier look named one.
    for (const copy of [english.workflows.stopRun, korean.workflows.stopRun]) {
      expect(stopLines(step({ ...ended, alreadyStopped: true }), copy)).toEqual([copy.alreadyStopped]);
    }
    expect(stopLines(step({ ...ended, alreadyStopped: true }), english.workflows.stopRun)).toEqual(["The session was already at its shell, so nothing was typed."]);
    for (const view of [step(stopped, unconfirmed), step(ended), step({ ...stopped, refusedTool: "Bash" }, { status: "failed", code: "STOP_QUESTION_REFUSED" }), step(stopped, { status: "waiting", finishedAt: null })]) {
      const body = detail(view);
      expect([...body.matchAll(/<dt[^>]*>([^<]*)<\/dt>/g)].map((match) => match[1])).not.toContain("program");
      expect(body).toContain("Claude Code");
    }
  });
});

describe("a program's exit command in settings", () => {
  const dialog = (initial: Parameters<typeof blankSpec>[0] | ReturnType<typeof blankSpec>): string =>
    render(AiProgramDialog, { props: { open: true, inline: true, initial: typeof initial === "string" ? (builtinSpec(initial) ?? blankSpec(initial)) : initial, rowId: null } }).body;

  it("[TC-PDWEB-441] shows the stored command, and says what an empty one means for a built-in and for another program", () => {
    expect(dialog({ ...blankSpec("mycli"), exitText: ":quit now" })).toMatch(/id="ai-program-exitText"[^>]*value=":quit now"|value=":quit now"[^>]*id="ai-program-exitText"/);
    expect(dialog("claude")).toContain("the built-in's own, /exit");
    expect(dialog("gemini")).toContain("the built-in's own, /quit");
    expect(dialog("mycli")).toContain("that step cannot end this program");
  });
});
