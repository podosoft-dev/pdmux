import { describe, expect, it, vi } from "vitest";
import { render } from "svelte/server";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { decisionHeldText, decisionReasonText, shownOutputKey, taskDecisions } from "../src/lib/workflows/task-view";
import type { WorkflowStepView } from "../src/lib/workflows/types";

/** The page's language and its words; a test that draws another language puts the English back. */
const shown = vi.hoisted(() => ({ data: {} as Record<string, unknown> }));
shown.data = { locale: "en", messages: english };
vi.mock("$app/state", () => ({ page: shown }));

const LONG = `Which database should the migration use? ${"x".repeat(250)} 😀`;
const DECISIONS = [
  { at: "2026-12-14T01:01:00.000Z", kind: "question", question: LONG, answer: "2. Use Postgres", reason: "The task names Postgres.", by: "ai", costUsd: 0.01, durationMs: 900 },
  { at: "2026-12-14T01:02:00.000Z", kind: "permission", question: "Delete the build folder?", answer: "", reason: "A deletion needs a person.", by: "person", costUsd: null, durationMs: null },
];

function step(nodeType: string, output: Record<string, unknown> | null): WorkflowStepView {
  return {
    id: "s1", nodeId: "task", nodeType, status: "succeeded", attempt: 1, branch: "done", code: null, message: null, output,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-14T01:00:00.000Z",
    startedAt: "2026-12-14T01:00:00.000Z", finishedAt: "2026-12-14T01:05:00.000Z",
  };
}
const draw = (nodeType: string, output: Record<string, unknown> | null) => render(RunTimeline, { props: { steps: [step(nodeType, output)], definition: null, selected: null, now: Date.parse("2026-12-14T01:10:00Z"), onSelect: () => undefined } }).body;

describe("[TC-PDWEB-368] a run lists what a task answered under its step", () => {
  it("draws a row for each decision with who, the question, the answer and the reason, on a task and on a wait", () => {
    for (const type of ["agent.task", "agent.wait"]) {
      const body = draw(type, { decisions: DECISIONS, held: "judge" });
      expect(body.match(/data-testid="workflow-timeline-decision"/g), type).toHaveLength(2);
      expect([...body.matchAll(/data-testid="workflow-timeline-decision" data-by="([a-z]+)"/g)].map((match) => match[1])).toEqual(["ai", "person"]);
      expect(body).toContain("2. Use Postgres");
      expect(body).toContain("The task names Postgres.");
      expect(body).toContain(`title="${LONG}"`);
      expect(body).toContain("The AI decided that a person should answer.");
    }
  });

  it("says why the last question went to a person, one sentence for every reason, in both languages", () => {
    const reasons = Object.keys(english.workflows.runView.task.held);
    // That every reason the engine gives is here is TC-PDFLOW-677, which reads them from the engine itself.
    expect(reasons.length).toBeGreaterThan(0);
    reasons.sort();
    expect(Object.keys(korean.workflows.runView.task.held).sort()).toEqual(reasons);
    for (const reason of reasons) expect(decisionHeldText({ held: reason }, english.workflows), reason).toBeTruthy();
    expect(decisionHeldText({ held: "something-new" }, english.workflows)).toBeNull();
    expect(decisionHeldText(null, english.workflows)).toBeNull();
    // pdmux's own answers: it allows only its result file; a refusal of before does not say why, and was a command shown in part.
    const refused = { by: "pdmux" as const, question: "Bash: set -e", answer: "refuse: pdmux can check a command only when its question shows all of it.", reason: "x" };
    for (const copy of [english.workflows, korean.workflows]) {
      expect(decisionReasonText(refused, copy)).toBe(copy.runView.task.partialRefused);
      expect(decisionReasonText({ ...refused, answer: "allow once" }, copy)).toBe(copy.runView.task.ownFile);
    }
  });

  it("draws nothing without decisions, skips malformed entries, and keeps the list out of the output table", () => {
    expect(draw("agent.task", { outcome: "done" })).not.toContain("workflow-timeline-decisions");
    expect(draw("agent.task", { decisions: [] })).not.toContain("workflow-timeline-decisions");
    expect(taskDecisions("agent.prompt", { decisions: DECISIONS })).toEqual([]);
    expect(taskDecisions("agent.task", { decisions: [...DECISIONS, null, { by: "robot", question: "x" }, { by: "ai" }] })).toHaveLength(2);
    expect(shownOutputKey("agent.task", "decisions")).toBe(false);
    expect(shownOutputKey("agent.wait", "decisions")).toBe(false);
    expect(shownOutputKey("agent.wait", "idle")).toBe(true);
  });
});

describe("[TC-PDWEB-397] the decisions a task already made show under it while it waits for a person, as after its end", () => {
  // A task's working state while a question waits for a person: the shape of `DeskState`
  // (apps/api/src/workflows/ask-desk.ts), which keeps the decisions until the step ends.
  const desk = {
    phase: "turn", ask: null, judgeUntil: null, press: null, verdict: null, judged: 1, seen: { q1: 1, p1: 1 }, refused: {}, allowedKeys: [],
    held: { id: "p1", why: "judge", since: Date.parse("2026-12-14T01:02:00.000Z"), kind: "permission" }, decisions: [DECISIONS[0]], costUsd: 0.01, since: null,
  };
  const waiting = (): WorkflowStepView => ({ ...step("agent.task", { desk, actions: [{ what: "prompt", at: "2026-12-14T01:00:01.000Z", outcome: "sent" }] }), status: "running", branch: null, finishedAt: null });

  it("lists the AI's answer from the working state while the step runs, and the same row once the step has ended", () => {
    const running = render(RunTimeline, { props: { steps: [waiting()], definition: null, selected: null, now: Date.parse("2026-12-14T01:03:00.000Z"), onSelect: () => {} } }).body;
    expect([...running.matchAll(/data-testid="workflow-timeline-decision" data-by="([a-z]+)"/g)].map((match) => match[1])).toEqual(["ai"]);
    expect(running).toContain("2. Use Postgres");
    expect(running).toContain("The task names Postgres.");
    const ended = draw("agent.task", { decisions: [DECISIONS[0]] });
    expect([...ended.matchAll(/data-testid="workflow-timeline-decision" data-by="([a-z]+)"/g)].map((match) => match[1])).toEqual(["ai"]);
    // The ended step's own list wins over a working state left beside it.
    expect(taskDecisions("agent.task", { decisions: DECISIONS, desk })).toHaveLength(2);
    expect(taskDecisions("agent.task", { desk: { decisions: "none" } })).toEqual([]);
    expect(taskDecisions("agent.prompt", { desk })).toEqual([]);
  });
});

describe("[TC-PDFLOW-716] a question handed to a person reads as waiting for them, never as answered by them", () => {
  const held = { at: "2026-12-14T01:02:00.000Z", kind: "permission", question: "Delete the build folder?", answer: "", reason: "A deletion needs a person.", by: "held", costUsd: 0.01, durationMs: 900 };
  const by = (body: string) => [...body.matchAll(/data-testid="workflow-timeline-decision-by">([^<]*)</g)].map((match) => match[1]);
  const at = (status: WorkflowStepView["status"], decisions: unknown[]) =>
    render(RunTimeline, { props: { steps: [{ ...step("agent.task", { decisions }), status, ...(status === "running" ? { branch: null, finishedAt: null } : {}) }], definition: null, selected: null, now: Date.parse("2026-12-14T01:03:00.000Z"), onSelect: () => {} } }).body;

  it("while the step runs it waits for a person; once it ended, it went to one; answered, it is the person's", () => {
    expect(by(at("running", [held]))).toEqual([english.workflows.runView.task.by.held]);
    expect(by(at("succeeded", [held]))).toEqual([english.workflows.runView.task.by.heldEnded]);
    expect(by(at("succeeded", [{ ...held, by: "person" }]))).toEqual([english.workflows.runView.task.by.person]);
    expect(taskDecisions("agent.task", { decisions: [held] }).map((entry) => entry.by)).toEqual(["held"]);
    // A row of before, `person` with no answer, still reads.
    expect(taskDecisions("agent.task", { decisions: [DECISIONS[1]] }).map((entry) => entry.by)).toEqual(["person"]);
    expect(korean.workflows.runView.task.by.held).not.toBe(korean.workflows.runView.task.by.person);
  });
});

describe("[TC-PDWEB-411] the reason a question went to a person reads in the page's language", () => {
  const notPressed = { at: "2026-12-14T01:02:00.000Z", kind: "permission", question: "npm test", answer: "", reason: "The agent did not press the answer: ANSWER_QUEUED", by: "held", why: "not-pressed", costUsd: null, durationMs: null };
  const copy = korean.workflows;
  it("pdmux's own reason comes from the catalogue, with what it leaves out; the AI's words and an older row stay as written", () => {
    const [held] = taskDecisions("agent.task", { decisions: [notPressed] });
    expect(decisionReasonText(held, copy as never)).toBe(korean.workflows.runView.task.held["not-pressed"]);
    const [rules] = taskDecisions("agent.task", { decisions: [{ ...notPressed, why: "rules", detail: "trigger.body.repo", reason: "The rules name a value: trigger.body.repo" }] });
    expect(decisionReasonText(rules, copy as never)).toBe(`${korean.workflows.runView.task.held.rules} (trigger.body.repo)`);
    const [ai] = taskDecisions("agent.task", { decisions: [{ ...notPressed, why: undefined, reason: "It deletes data" }] });
    expect(decisionReasonText(ai, copy as never)).toBe("It deletes data");
    expect(decisionReasonText(taskDecisions("agent.task", { decisions: [DECISIONS[1]] })[0], copy as never)).toBe("A deletion needs a person.");
  });
});

describe("[TC-PDWEB-415] the run page says why pdmux refused what the AI allowed: a write outside the folder, or a command shown in part", () => {
  const row = { at: "2026-12-16T01:02:00.000Z", kind: "permission", question: "Write: /tmp/elsewhere/a.txt", answer: "refuse: pdmux allows a write only inside this session's working folder", reason: "pdmux refused it", by: "pdmux", costUsd: null, durationMs: null };
  const reasons = (body: string) => [...body.matchAll(/data-testid="workflow-timeline-decision-reason">([^<]*)</g)].map((match) => match[1]);

  it("each refusal has its own sentence under the step, in the page's language, and neither is the other's", () => {
    const data = shown.data;
    try {
      for (const [locale, messages] of [["en", english], ["ko", korean]] as const) {
        shown.data = { locale, messages };
        const words = messages.workflows.runView.task;
        const body = draw("agent.task", { decisions: [{ ...row, refused: "outside" }, { ...row, question: "Bash: set -e", refused: "partial" }], held: "outside" });
        expect(reasons(body), locale).toEqual([words.outsideRefused, words.partialRefused]);
        expect(words.outsideRefused, locale).not.toBe(words.partialRefused);
        expect(body, locale).toContain(words.held.outside);
      }
    } finally {
      shown.data = data;
    }
    expect(english.workflows.runView.task.outsideRefused).toContain("outside the working folder");
    expect(korean.workflows.runView.task.outsideRefused).not.toBe(english.workflows.runView.task.outsideRefused);
  });
});
