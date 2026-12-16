import { afterEach, describe, expect, it } from "bun:test";
import type { WorkflowRunEditInput } from "@pdmux/mcp";

import { cleanEngineRuns, engineRun, flow, HOST, type Json } from "./engine-run.fixture";
import { mcpOf, type Fixture } from "./workflow-http.fixture";

afterEach(cleanEngineRuns);

const echo = (word: string): Json => ({ hostId: HOST, command: "echo", args: [word] });
/** A wait that keeps the run at the door, then a group of two commands whose last one asks for another pass. */
const grouped = (): Json =>
  flow(
    [
      { id: "wait", type: "delay", config: { ms: 60_000 } },
      { id: "review", type: "repeat", config: { max: 2 } },
      { id: "cmd", type: "host.exec", group: "review", config: echo("one") },
      { id: "nudge", type: "host.exec", group: "review", config: echo("nudge") },
    ],
    [["start", "wait"], ["wait", "review"], ["cmd", "nudge"], ["nudge", "review"]],
  );

describe("a step in a repeat group, changed over MCP while the run runs", () => {
  it("[TC-PDMCP-179] workflow_run_edit edits a step in the group and puts one in, and both run in every pass", async () => {
    const f = await engineRun();
    const run = await f.start(grouped());
    const gateway = mcpOf({ service: f.service } as unknown as Fixture, "admin");
    const edit = async (input: Omit<WorkflowRunEditInput, "revision">): Promise<void> => {
      await gateway.workflowRunEdit(run.id, { revision: (await f.run(run.id)).revision, ...input } as WorkflowRunEditInput);
    };
    await edit({ action: "update", nodeId: "nudge", node: { config: echo("nudged") } });
    await edit({ action: "insert", nodeId: "nudge", position: "after", node: { type: "host.exec", name: "After", config: echo("after") } });
    await edit({ action: "insert", nodeId: "review", position: "before", node: { type: "host.exec", name: "Once", config: echo("outside") } });
    const nodes = (JSON.parse((await f.run(run.id)).definition ?? "{}") as { nodes: Array<{ id: string; name?: string; group?: string }> }).nodes;
    expect(nodes.filter((node) => node.group === "review").map((node) => node.name ?? node.id).sort()).toEqual(["After", "cmd", "nudge"]);
    expect(nodes.find((node) => node.name === "Once")?.group).toBeUndefined();

    f.clock.now += 61_000;
    await f.settle();
    const ran = f.out.filter((sent) => sent.kind === "exec").map((sent) => (sent.what.args as string[])[0]);
    expect(ran).toEqual(["outside", "one", "nudged", "after", "one", "nudged", "after"]);
  });
});
