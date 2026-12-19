import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer } from "@pdmux/mcp";
import { describe, expect, it } from "bun:test";

import { RUN_CONVERSATION, runFlow, runHarnesses } from "./agent-run.fixture";
import { engineFlow, HOST } from "./engine.fixture";

const made = runHarnesses();
const work = (extra: Record<string, unknown>) => ({ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 }, ...extra });
/** Long enough for the sweep to find what a lost queue job was for. */
const SWEPT = 5 * 60_000;
const after = { id: "after", type: "host.exec", config: { hostId: HOST, command: "after" } };

describe("an agent.run that fails", () => {
  it("[TC-PDAUTO-386] retry starts a new job after its wait, and the attempt before keeps its conversation and its cost", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow({}, { retry: { attempts: 2, delayMs: 5_000 } }));
    await h.hear();
    h.host.end(h.jobId(), { exitCode: 1 });
    await h.hear();
    expect(h.host.starts).toHaveLength(1);
    expect(h.delayed.at(-1)?.delayMs).toBeGreaterThanOrEqual(5_000);
    await h.later(SWEPT);
    const second = h.host.starts[1]?.jobId;
    if (!second) throw new Error("Nothing was started again");
    expect(second).not.toBe(h.jobId());
    h.host.end(second);
    await h.hear();
    const step = (await h.steps(runId)).get("work");
    expect(step).toMatchObject({ status: "succeeded", output: { jobId: second, conversationId: RUN_CONVERSATION } });
    expect(step?.output?.previousAttempts).toMatchObject([{ code: "AGENT_RUN_FAILED", conversationId: RUN_CONVERSATION, costUsd: 0.00410228, transcriptPath: expect.stringContaining("/.claude/projects/") }]);
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-386] its attempts are counted: the last failure is the step's", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow({}, { retry: { attempts: 1, delayMs: 5_000 } }));
    for (const attempt of [0, 1]) {
      await h.hear();
      const job = h.host.starts[attempt]?.jobId;
      if (!job) throw new Error(`No attempt ${attempt + 1}`);
      h.host.end(job, { exitCode: 1 });
      await h.hear();
      await h.later(SWEPT);
    }
    expect(h.host.starts).toHaveLength(2);
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "failed", code: "AGENT_RUN_FAILED", attempt: 1 });
  });

  it("[TC-PDAUTO-386] onError: the run goes on past it, or takes its failure branch, or stops", async () => {
    for (const [extra, edge, then] of [[{ onError: "continue" }, "success", "succeeded"], [{}, "failure", "succeeded"], [{}, "success", "failed"]] as const) {
      const h = await made();
      const { runId } = await h.start(engineFlow([work(extra), after], [["start", "work"], ["work", "after", edge]]));
      await h.hear();
      h.host.end(h.jobId(), { exitCode: 1 });
      await h.hear();
      expect((await h.steps(runId)).get("work")).toMatchObject({ status: "failed", code: "AGENT_RUN_FAILED" });
      expect(h.execs.map((exec) => exec.command)).toEqual(then === "failed" ? [] : ["after"]);
      if (then === "succeeded") await h.answerExec(0);
      expect((await h.run(runId)).status).toBe(then);
    }
  });
});

describe("where an agent.run may go", () => {
  it("[TC-PDAUTO-386] a workflow's scope of ids refuses another host before anything is sent, and a key that is one host's has no tool that reaches a workflow", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow({}, {}, { hostScope: { hostIds: ["44444444-4444-4444-8444-444444444444"] } }));
    expect((await h.steps(runId)).get("work")).toMatchObject({ status: "failed", code: "HOST_OUT_OF_SCOPE" });
    expect(h.host.frames).toEqual([]);
    const client = new Client({ name: "spec", version: "0" });
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await Promise.all([createPdmuxMcpServer({ mode: "host", gateway: {} as never, hostLabel: "build-1", canRun: true }).connect(theirs), client.connect(ours)]);
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools).toContain("run_command");
    expect(tools.filter((name) => /workflow|agent/.test(name))).toEqual([]);
  });
});
