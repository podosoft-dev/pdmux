import { describe, expect, it } from "bun:test";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { ASK_REPORT_WAIT_MS, withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";

type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };

/** Times of a recorded run (Claude Code 2.1.347, 2026-12-15, run a): the third question was answered, the fourth was on the screen before its hook report. */
const ANSWERED_AT = Date.parse("2026-12-15T11:32:55.325Z");
const SCREEN_AT = Date.parse("2026-12-15T11:32:59.864Z");
const ANSWERED: MuxAsk = { kind: "permission", tool: "Bash", text: "./test.sh", questions: [], id: "mhOXposIbnhR", mode: "default" };
const FOURTH: MuxAsk = { kind: "permission", tool: "Bash", text: "git add calc.sh test.sh && git log --oneline -1", questions: [], id: "q4", mode: "default" };
const waiting = (ask: MuxAsk | null): DeskResult => ({ kind: "done", status: "succeeded", branch: "waiting", output: { ask } });

/** A desk on a task step; `hooked` puts the third question's answer on it, as in the recording. */
function harness(opts: { hooked: boolean; absent?: boolean }) {
  const calls: string[] = [];
  let now = SCREEN_AT;
  const decisions = opts.hooked ? [{ at: new Date(ANSWERED_AT).toISOString(), kind: "permission", question: "Bash: ./test.sh", answer: "allow once", reason: "ok", by: "ai", costUsd: 0.01, durationMs: 1 }] : [];
  const desk = { phase: "turn", ask: null, judgeUntil: null, press: null, verdict: null, judged: opts.hooked ? 3 : 0, seen: {}, refused: {}, allowedKeys: [], held: null, decisions, costUsd: 0, since: opts.hooked ? { sentAt: ANSWERED_AT - 300, doneAt: ANSWERED_AT, askId: ANSWERED.id } : null };
  const step: DeskStep = { id: "s1", dispatchId: null, output: { desk } };
  let turns: DeskResult[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    holds: async () => false,
    now: () => now,
    agentCanMatch: async () => true,
    save: async (_s, output) => { step.output = output; step.dispatchId = null; return true; },
    purpose: async () => "Make the tests pass",
    rules: async (_r, text) => ({ ok: true, text }),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
    launchJudge: async () => { calls.push("judge"); step.dispatchId = "exec-1"; return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" }; },
    send: async () => { calls.push("send"); step.dispatchId = "d-1"; return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" }; },
    awaitDispatch: async () => ({ kind: "done", status: "succeeded", output: {} }),
    allowed: () => undefined,
    hasBranch: () => false,
    hooksAbsent: async () => opts.absent === true,
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai", max: 10 } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition, node, step, session: { hostId: "h" }, deadline: new Date(SCREEN_AT + 3_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  const held = () => (step.output?.desk as { held: { why: string } | null }).held?.why ?? null;
  return { calls, go, held, at: (ms: number) => (now = SCREEN_AT + ms), queue: (...r: DeskResult[]) => (turns = r) };
}

describe("[TC-PDFLOW-683] a question on the screen before its hook report waits for it; no-hooks only when true", () => {
  it("replayed: the screen's waiting at 11:32:59.864 waits, and the report 1.5 s later goes to the judge", async () => {
    const h = harness({ hooked: true });
    h.queue(waiting(null));
    const first = await h.go();
    expect(first.kind).toBe("wait");
    expect(h.held()).toBeNull();
    h.at(1_500);
    h.queue(waiting(FOURTH));
    await h.go();
    expect(h.calls).toEqual(["judge"]);
    expect(h.held()).toBeNull();
  });

  it(`no report within ${ASK_REPORT_WAIT_MS} ms: a person's, saying the hooks did not report it`, async () => {
    const h = harness({ hooked: true });
    h.queue(waiting(null));
    await h.go();
    h.at(ASK_REPORT_WAIT_MS - 1);
    h.queue(waiting(null));
    expect((await h.go()).kind).toBe("wait");
    h.at(ASK_REPORT_WAIT_MS);
    h.queue(waiting(null));
    await h.go();
    expect(h.held()).toBe("unreported");
    expect(h.calls).toEqual([]);
  });

  it("no-hooks at once only when the host says the hooks are absent", async () => {
    for (const opts of [{ hooked: true, absent: true }, { hooked: false, absent: true }]) {
      const h = harness(opts);
      h.queue(waiting(null));
      await h.go();
      expect(h.held()).toBe("no-hooks");
    }
  });
});
