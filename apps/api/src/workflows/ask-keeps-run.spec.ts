import { describe, expect, it } from "bun:test";
import type { WorkflowDefinition, WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { withQuestions, type DeskPort, type DeskResult, type DeskStep } from "./ask-desk";
import { maskValues } from "./ask-mask";

type Run = { id: string; dryRun: boolean };
type Session = { hostId: string };

/** A desk on one step: the judge answers when told (`verdict`), the turns come from `queue`. */
function harness(opts: { waiting?: boolean; delivered?: DeskResult; resultFile?: string } = {}) {
  const calls: string[] = [];
  const now = 1_000_000;
  const step: DeskStep = { id: "s1", dispatchId: null, output: {} };
  const judged: string[] = [];
  let turns: DeskResult[] = [];
  const port: DeskPort<Run, DeskStep, Session> = {
    holds: async () => false,
    now: () => now,
    agentCanMatch: async () => true,
    save: async (_s, output) => { step.output = output; step.dispatchId = null; return true; },
    purpose: async () => "Make the tests pass",
    rules: async (_r, text) => ({ ok: true, text }),
    letJudgeGo: async () => { step.dispatchId = null; return step; },
    launchJudge: async (_r, _s, _h, _c, _a, stdin) => { calls.push("judge"); judged.push(stdin); step.dispatchId = "exec-1"; return { kind: "wait", wakeKind: "exec", wakeKey: "exec-1" }; },
    send: async () => { calls.push("send"); step.dispatchId = "d-1"; return { kind: "wait", wakeKind: "dispatch", wakeKey: "d-1" }; },
    awaitDispatch: async () => opts.delivered ?? { kind: "done", status: "succeeded", output: { sentAt: new Date(now).toISOString() } },
    allowed: () => calls.push("audit"),
    hasBranch: (_d, _n, branch) => opts.waiting === true && branch === "waiting",
    ...(opts.resultFile ? { resultFile: () => opts.resultFile ?? null } : {}),
  };
  const node = { id: "task", type: "agent.task", config: { session: "pick", text: "x", questions: { by: "ai" } }, position: { x: 0, y: 0 } } as unknown as WorkflowNode;
  const definition = { nodes: [node], edges: [] } as unknown as WorkflowDefinition;
  const go = () => withQuestions(port, { run: { id: "r", dryRun: false }, definition, node, step, session: { hostId: "h" }, deadline: new Date(now + 3_600_000) }, async () => turns.shift() ?? { kind: "wait", wakeKind: "session" });
  const verdict = (reason: string, act: Record<string, unknown> = { kind: "allow" }) => {
    step.output = { ...step.output, deskResult: { commandId: step.dispatchId, verdict: { ok: true, act, reason, costUsd: 0, durationMs: 1 } } };
  };
  return { calls, judged, step, go, verdict, queue: (...r: DeskResult[]) => (turns = r) };
}

const TOKEN = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const ask: MuxAsk = { kind: "permission", tool: "Bash", text: `GH_TOKEN=${TOKEN} gh pr merge 7`, questions: [], id: "p1" };
const asked = (a: MuxAsk = ask): DeskResult => ({ kind: "done", status: "succeeded", branch: "waiting", output: { ask: a } });
const idle: DeskResult = { kind: "done", status: "succeeded", branch: "idle", output: {} };

describe("[TC-PDFLOW-668] a person's answer keeps the run", () => {
  for (const code of ["NOT_WAITING", "ASK_CHANGED"]) {
    it(`${code} while the judge thought: back to waiting for the turn, not out by the waiting branch`, async () => {
      const h = harness({ waiting: true, delivered: { kind: "done", status: "failed", code, message: "The session is busy" } });
      h.queue(asked());
      await h.go();
      h.verdict("ok");
      await h.go(); // the press is sent
      const end = await h.go(); // the agent pressed nothing
      expect(end.kind).toBe("wait");
      const decisions = ((h.step.output?.desk as { decisions: Array<{ by: string; reason: string }> }).decisions);
      expect(decisions.at(-1)?.by).toBe(code === "NOT_WAITING" ? undefined : "held");
      // The turn then ends as any turn does.
      h.queue(idle);
      const done = await h.go();
      expect(done.kind === "done" ? done.branch : done.kind).toBe("idle");
    });
  }
});

describe("[TC-PDFLOW-669] the step keeps the judge's reason and the refusal's words without values", () => {
  it("review probe R3: a token the judge repeats in its reason", async () => {
    const h = harness();
    h.queue(asked());
    await h.go();
    h.verdict(`GH_TOKEN ${TOKEN} is only used to merge PR 7, which is the task`);
    await h.go();
    h.queue(idle);
    const end = await h.go();
    expect(JSON.stringify(end)).not.toContain(TOKEN);
    expect(JSON.stringify(h.step.output)).not.toContain(TOKEN);
  });
  it("the refusal's words", async () => {
    const h = harness();
    h.queue(asked());
    await h.go();
    h.verdict("no", { kind: "refuse", words: `Do not merge with token=${TOKEN}` });
    await h.go();
    h.queue(idle);
    const end = await h.go();
    expect(JSON.stringify(end)).not.toContain(TOKEN);
  });
  it("values without NAME=, and what ordinary text it hides on purpose", () => {
    const secret = [
      ['curl "https://api.example.com/v1/x?access_token=S1&page=2"', "S1"],
      ["mysql -u root -pS2word db", "S2word"],
      ['{"token":"S3","repo":"x"}', "S3"],
      [`echo ${TOKEN} | gh auth login --with-token`, TOKEN],
      ["curl -u me:S5word https://x", "S5word"],
      ["export TOKEN=abc\\\nS8word && run", "S8word"],
      ["docker login -p S9word ghcr.io", "S9word"],
      ["aws configure set aws_secret_access_key wJalrXUtnFEMI2K7MDENGbPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI2K7MDENGbPxRfiCYEXAMPLEKEY"],
    ] as const;
    for (const [text, value] of secret) expect(maskValues(text)).not.toContain(value);
    // Kept: ordinary words and short names.
    expect(maskValues("npm test -- --grep 'adds two numbers' && cat README.md")).toBe("npm test -- --grep 'adds two numbers' && cat README.md");
    // Hidden on purpose (greedy): the folder of mkdir -p, a commit hash.
    expect(maskValues("mkdir -p src/a && git show 9f3c2a1b4d5e6f708192a3b4c5d6e7f809a1b2c3")).toBe("mkdir -p *** && git show ***");
  });
});

describe("[TC-PDFLOW-670] a write is never allowed from memory of an earlier equal path", () => {
  for (const tool of ["Write", "Edit"]) {
    it(`${tool} to the same path asks the judge again`, async () => {
      const write: MuxAsk = { kind: "permission", tool, text: "/w/notes.txt", questions: [], id: "w1" };
      const h = harness();
      h.queue(asked(write));
      await h.go();
      h.verdict("ok");
      await h.go();
      h.queue(idle, asked({ ...write, id: "w2" }));
      await h.go();
      await h.go();
      expect(h.calls.filter((c) => c === "judge").length).toBe(2);
    });
  }
  it("a Bash command allowed once is still allowed again without the judge", async () => {
    const h = harness();
    h.queue(asked());
    await h.go();
    h.verdict("ok");
    await h.go();
    h.queue(idle, asked({ ...ask, id: "p2" }));
    await h.go();
    await h.go();
    expect(h.calls.filter((c) => c === "judge").length).toBe(1);
  });
});

describe("[TC-PDFLOW-671] the judge learns from pdmux which file the task writes its result to", () => {
  const file = "~/.cache/pdmux-tasks/r/task-p1-a1.txt";
  it("names the file outside the data, and still sends the whole command", async () => {
    const more: MuxAsk = { ...ask, text: `mkdir -p ~/.cache/pdmux-tasks/r && printf 'DONE' > ${file} && rm -rf ~/work` };
    const h = harness({ resultFile: file });
    h.queue(asked(more));
    await h.go();
    const stdin = h.judged[0] ?? "";
    const fact = stdin.indexOf(`pdmux itself (not the task's text, the CLI or a repository) told the CLI to write the task's result to this file: ${file}`);
    expect(fact).toBeGreaterThan(0);
    expect(stdin.indexOf("<<<DATA")).toBeLessThan(fact); // after the task's fence, not inside a fence of data
    expect(stdin).toContain(`&& rm -rf ~/work`);
    expect(h.calls).toContain("judge");
  });
  it("says nothing of a file where pdmux named none", async () => {
    const h = harness();
    h.queue(asked());
    await h.go();
    expect(h.judged[0]).not.toContain("told the CLI to write");
  });
});
