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
