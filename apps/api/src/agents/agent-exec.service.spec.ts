import { describe, expect, it } from "bun:test";

import { agentDownstreamSchema, type AgentExec } from "@pdmux/protocol";

import type { HostsService } from "../hosts/hosts.service";
import { AgentExecService } from "./agent-exec.service";
import type { AgentRegistryService } from "./agent-registry.service";

const HOST = "11111111-1111-4111-8111-111111111111";

/** The service with one host whose agent takes a frame only if the contract does, and answers at once. */
function harness() {
  const frames: AgentExec[] = [];
  const registry = {
    sendToHost: (_hostId: string, raw: unknown) => {
      const frame = agentDownstreamSchema.parse(JSON.parse(JSON.stringify(raw)));
      if (frame.type !== "exec") throw new Error(`Unexpected ${frame.type}`);
      frames.push(frame.exec);
      queueMicrotask(() => service.settle({ commandId: frame.exec.commandId, exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" }));
      return true;
    },
  };
  const hosts = { get: async () => ({ id: HOST, enabled: true, capabilities: ["exec"] }) };
  const service = new AgentExecService(registry as unknown as AgentRegistryService, hosts as unknown as HostsService);
  return { service, frames };
}

describe("the run a command is for", () => {
  const context = { runId: "00000000-0000-4000-8000-0000000000a1", workflowId: "00000000-0000-4000-8000-0000000000b1", nodeId: "lock" };

  it("[TC-PDFLOW-992] goes to the host with the command", async () => {
    const { service, frames } = harness();
    await service.run("org", HOST, { command: "deploy", context });
    expect(frames.map((frame) => frame.context)).toEqual([context]);
  });

  it("[TC-PDMCP-178] a command asked for through MCP's run_command names no run", async () => {
    const { service, frames } = harness();
    await service.run("org", HOST, { command: "deploy", args: ["--now"], cwd: "/srv", timeoutMs: 5_000 });
    expect(frames).toHaveLength(1);
    expect(frames[0]).not.toHaveProperty("context");
  });
});

describe("[TC-PDAUTO-280] a result that comes back after the server started again", () => {
  const ran = (commandId: string) => ({ commandId, exitCode: 0, stdout: "done", stderr: "", truncated: false, timedOut: false, code: null, message: "" });

  it("[TC-PDAUTO-280] goes out under the caller's own id and, with no waiter left, reaches the listener with its host", async () => {
    const { service, frames } = harness();
    const commandId = "00000000-0000-4000-8000-0000000000c1";
    await service.run("org", HOST, { command: "deploy", commandId });
    expect(frames[0]?.commandId).toBe(commandId);
    // A new process: the waiter of the first one is gone.
    const restarted = harness().service;
    const heard: Array<[string, string]> = [];
    restarted.onUnclaimed(async (hostId, result) => { heard.push([hostId, result.commandId]); });
    restarted.settle(ran(commandId), HOST);
    // Without the host it came from, nothing is offered: one agent cannot answer another host's command.
    restarted.settle(ran(commandId));
    await Bun.sleep(0);
    expect(heard).toEqual([[HOST, commandId]]);
  });
});
