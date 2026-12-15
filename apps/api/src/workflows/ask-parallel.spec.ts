import { describe, expect, it } from "bun:test";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";

type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };

/**
 * A task step whose CLI ran two commands of one message while one of them asked (measured with Claude
 * Code 2.1.347, 2026-12-15: the dialog stays open while the other command starts and ends). The judge
 * answers when told (`verdict`), the turns come from `queue`, the agent's answers from `delivered`.
 */
function harness() {
  const calls: string[] = [];
  const held: string[] = [];
  const now = 1_000_000;
  const step: DeskStep = { id: "s1", dispatchId: null, output: {} };
  let turns: DeskResult[] = [];
  let delivered: DeskResult[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    now: () => now,
    agentCanMatch: async () => true,
    save: async (_s, output) => { step.output = output; step.dispatchId = null; return true; },
    purpose: async () => "Add a multiply function",
    rules: async (_r, text) => ({ ok: true, text }),
    launchJudge: async () => { calls.push("judge"); step.dispatchId = "exec-1"; return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" }; },
    send: async () => { calls.push("send"); step.dispatchId = "d-1"; return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" }; },
    awaitDispatch: async () => delivered.shift() ?? { kind: "done", status: "succeeded", output: { sentAt: new Date(now).toISOString() } },
    allowed: () => calls.push("audit"),
    hasBranch: (_d, _n, branch) => branch === "waiting",
    heldForPerson: (_r, _s, h) => held.push(h.id),
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai" } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition, node, step, session: { hostId: "h" }, deadline: new Date(now + 3_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  const verdict = () => {
    step.output = { ...step.output, deskResult: { commandId: step.dispatchId, verdict: { ok: true, act: { kind: "allow" }, reason: "reads the issue", costUsd: 0.01, durationMs: 1 } } };
  };
  const desk = () => step.output?.desk as { decisions: Array<{ by: string }>; held: { id: string; why: string } | null };
  const decisions = () => desk().decisions;
  return { calls, held, go, verdict, decisions, desk, queue: (...r: DeskResult[]) => (turns = r), deliver: (...r: DeskResult[]) => (delivered = r) };
}

const ask: MuxAsk = { kind: "permission", tool: "Bash", text: "cd ~/issues/7\nls -la\ncat issue.md", questions: [], id: "occ-1" };
const asked: DeskResult = { kind: "done", status: "succeeded", branch: "waiting", output: { ask } };
const idle: DeskResult = { kind: "done", status: "succeeded", branch: "idle", output: {} };
const refused: DeskResult = { kind: "done", status: "failed", code: "NOT_WAITING", message: "The session is busy; an answer goes only to an AI CLI that is asking something" };

describe("[TC-PDFLOW-706] a question asked while another command of the same message runs gets the AI's answer", () => {
  it("an answer refused while the same dialog is still open is judged once more, goes in, and no person is called", async () => {
    const h = harness();
    h.deliver(refused);
    h.queue(asked);
    await h.go(); // judged
    h.verdict();
    await h.go(); // pressed; the agent's look fell between two events of the CLI
    h.queue(asked); // the same occurrence, still open
    await h.go(); // refused: taken up again, judged once more
    expect(h.calls.filter((c) => c === "judge")).toHaveLength(2);
    h.verdict();
    await h.go(); // pressed again, and it goes in
    h.queue(idle);
    const end = await h.go();
    expect(end.kind === "done" ? end.branch : end.kind).toBe("idle");
    expect(h.calls.filter((c) => c === "send")).toHaveLength(2);
    expect(h.held).toEqual([]);
    expect(h.decisions().at(-1)?.by).toBe("ai");
  });

  it("refused a second time on the same occurrence, the question is a person's", async () => {
    const h = harness();
    h.deliver(refused, refused);
    h.queue(asked);
    await h.go(); // judged
    h.verdict();
    await h.go(); // pressed
    h.queue(asked);
    await h.go(); // refused once, still open: judged once more
    h.verdict();
    await h.go(); // pressed again
    h.queue(asked);
    await h.go(); // refused again, still open: a person's
    expect(h.desk().held).toMatchObject({ id: "occ-1", why: "moved" });
    expect(h.calls.filter((c) => c === "judge")).toHaveLength(2);
    expect(h.decisions().at(-1)?.by).toBe("person");
  });
});
