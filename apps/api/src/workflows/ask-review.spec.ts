import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { decideStdin, JUDGE_FOLDER_SCRIPT, type AskVerdict } from "./ask-decide";
import { approveKind, withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";
import { maskValues } from "./ask-mask";

/**
 * The second security review's findings, closed (`ask-desk.ts`, `ask-mask.ts`); the reviewer's probes R1 and R2 are here.
 */
type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };
type Filled = { ok: true; text: string } | { ok: false; missing: string };

function harness(options: { rules?: string; filled?: (text: string, encode: (value: string) => string) => Filled; branch?: boolean; dispatch?: DeskResult } = {}) {
  const calls: string[] = [];
  const now = 1_000_000;
  const step: DeskStep = { id: "s1", dispatchId: null, output: {} };
  const judged: string[] = [];
  let turns: DeskResult[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    holds: async () => false,
    now: () => now,
    agentCanMatch: async () => true,
    save: async (_s, output) => {
      step.output = output;
      step.dispatchId = null;
      return true;
    },
    purpose: async () => "Make the tests pass",
    rules: async (_r, text, encode) => (options.filled ?? ((t: string) => ({ ok: true, text: t })))(text, encode),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
    launchJudge: async (_r, _s, _h, _c, _a, stdin) => {
      calls.push("judge");
      judged.push(stdin);
      step.dispatchId = "exec-1";
      return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" };
    },
    send: async () => {
      calls.push("send");
      step.dispatchId = "d-1";
      return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" };
    },
    awaitDispatch: async () => options.dispatch ?? { kind: "done", status: "succeeded", output: { sentAt: new Date(now).toISOString() } },
    allowed: () => calls.push("audit"),
    hasBranch: () => options.branch === true,
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai", ...(options.rules ? { rules: options.rules } : {}) } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition, node, step, session: { hostId: "h" }, deadline: new Date(now + 3_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  const verdict = (value: AskVerdict) => {
    step.output = { ...step.output, deskResult: { commandId: step.dispatchId, verdict: value } };
  };
  return { calls, judged, step, go, verdict, queue: (...r: DeskResult[]) => (turns = r) };
}

const secret = "ghp_secretvalue123";
const ask: MuxAsk = { kind: "permission", tool: "Bash", text: `GH_TOKEN=${secret} gh pr merge 7`, questions: [], id: "p1" };
const asked = (value: MuxAsk = ask): DeskResult => ({ kind: "done", status: "succeeded", branch: "waiting", output: { ask: value } });
const desk = (step: DeskStep) => (step.output?.desk ?? {}) as { decisions: Array<{ by: string; question: string; answer: string; reason: string }>; held: { why: string } | null; refused: Record<string, number> };

describe("[TC-PDFLOW-663] no judge without the author's rules, and a judge that knows it sees only a path", () => {
  it("R1: rules whose value this run does not have send the question to a person, naming the value", async () => {
    const h = harness({ rules: "Never allow gh pr merge. Repo: {{ trigger.body.repo }}", filled: () => ({ ok: false, missing: "trigger.body.repo" }) });
    h.queue(asked());
    await h.go();
    expect(h.calls).not.toContain("judge");
    expect(desk(h.step).held?.why).toBe("rules");
    expect(desk(h.step).decisions.at(-1)).toMatchObject({ by: "held", reason: expect.stringContaining("trigger.body.repo") });
  });

  it("tells the judge that a file tool's ask is a path and not the content, and only for a file tool", () => {
    const input = (value: MuxAsk) => decideStdin({ purpose: "Fix the bug", rules: null, ask: value, history: [], nonce: "n" }) ?? "";
    const write = input({ kind: "permission", tool: "Write", text: "/work/src/a.ts", questions: [], id: "w" });
    expect(write).toContain("NOT what would be written");
    expect(write).toContain("inside the session's working folder");
    expect(input(ask)).not.toContain("NOT what would be written");
  });
});

describe("[TC-PDFLOW-664] the step keeps what was asked, without its values", () => {
  it("masks NAME=value, secret flags, secret headers and an address's credentials, and keeps the rest", () => {
    expect(maskValues(`GH_TOKEN=${secret} gh pr merge 7`)).toBe("GH_TOKEN=*** gh pr merge 7");
    const line = maskValues(`curl -H "Authorization: Bearer abc.def" --token t1 --password=p2 https://bob:hunter2@example.com/x KEY='a b' 🔑=1 X=🔑v`);
    for (const value of ["abc.def", "t1", "p2", "hunter2", "bob:", "'a b'", "🔑v"]) expect(line).not.toContain(value);
    expect(line).toContain("curl -H");
    expect(line).toContain("https://***@example.com/x");
    expect(maskValues("npm test -- --watch")).toBe("npm test -- --watch");
  });

  it("R2: the decisions of an allowed command hold no value of it", async () => {
    const h = harness();
    h.queue(asked());
    await h.go();
    h.verdict({ ok: true, act: { kind: "allow" }, reason: "ok", costUsd: 0, durationMs: 1 });
    await h.go();
    h.queue({ kind: "done", status: "succeeded", branch: "idle", output: {} });
    const end = await h.go();
    expect(JSON.stringify(end)).not.toContain(secret);
    expect(JSON.stringify(h.step.output)).not.toContain(secret);
    expect(JSON.stringify(end)).toContain("GH_TOKEN=*** gh pr merge 7");
  });

  it("a question held for a person keeps its ask on the step without values", async () => {
    const h = harness({ branch: true });
    h.queue(asked());
    await h.go();
    h.verdict({ ok: true, act: { kind: "person" }, reason: "A merge is a person's", costUsd: 0, durationMs: 1 });
    const end = await h.go();
    expect(end).toMatchObject({ kind: "done", branch: "waiting" });
    expect(JSON.stringify(end)).not.toContain(secret);
    expect(JSON.stringify(end)).toContain("gh pr merge 7");
  });
});

describe("[TC-PDFLOW-665] a refusal that went in is recorded as one; the review's untested guards", () => {
  it("records a refusal whose words could not follow as refused by the AI, with a note, and counts it", async () => {
    const h = harness({ dispatch: { kind: "done", status: "failed", code: "REFUSED_NO_WORDS", message: "The refusal went in; its words were not sent" } });
    h.queue(asked());
    await h.go();
    h.verdict({ ok: true, act: { kind: "refuse", words: "Do not merge" }, reason: "Not the task", costUsd: 0, durationMs: 1 });
    await h.go();
    expect(h.calls).toContain("send");
    const result = await h.go();
    expect(result.kind).toBe("wait");
    const last = desk(h.step).decisions.at(-1);
    expect(last).toMatchObject({ by: "ai", reason: expect.stringContaining("could not follow") });
    expect(last?.answer).toContain("refuse");
    expect(Object.values(desk(h.step).refused)).toEqual([1]);
    expect(h.calls).toContain("audit");
  });

  it("approves a plan in bypass only when the workflow allows bypass", () => {
    const node = { id: "t", type: "agent.task", config: { session: "s" }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
    const start = { id: "st", type: "agent.start", config: { session: "s", permissionMode: "planBypass" }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
    const definition = (allowBypass: boolean) => ({ nodes: [start, node], edges: [], allowBypass }) as unknown as WorkflowDefinition;
    expect(approveKind(definition(false), node)).toBe("manual");
    expect(approveKind(definition(true), node)).toBe("bypass");
  });

  it("runs the judge's CLI inside the new empty folder, never where the agent stands", async () => {
    const out = mkdtempSync(join(tmpdir(), "pdmux-judge-cwd-"));
    try {
      const child = Bun.spawn(["sh", "-c", JUDGE_FOLDER_SCRIPT, "pdmux-judge", "5", "sh", "-c", `pwd > "${out}/folder"; ls -A > "${out}/list"`], { cwd: out, stdin: new TextEncoder().encode(""), stdout: "ignore", stderr: "ignore" });
      expect(await child.exited).toBe(0);
      const folder = readFileSync(join(out, "folder"), "utf8").trim();
      expect(folder).not.toBe(out);
      expect(readFileSync(join(out, "list"), "utf8")).toBe("");
      expect(existsSync(folder)).toBe(false);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }, 10_000);
});
