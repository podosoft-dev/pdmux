import { describe, expect, it } from "bun:test";

import { agentDownstreamSchema, type AgentExec } from "@pdmux/protocol";

import type { HostsService } from "../hosts/hosts.service";
import { AgentExecService } from "./agent-exec.service";
import type { AgentRegistryService } from "./agent-registry.service";
import { ReconnectingAgent } from "./reconnecting-agent.fixture";

const HOST = "11111111-1111-4111-8111-111111111111";

/** The service with one host whose agent takes a frame only if the contract does, and answers at once. */
function harness() {
  const frames: AgentExec[] = [];
  const registry = {
    sendToHost: (_hostId: string, raw: unknown) => {
      const frame = agentDownstreamSchema.parse(JSON.parse(JSON.stringify(raw)));
      if (frame.type !== "exec") throw new Error(`Unexpected ${frame.type}`);
      frames.push(frame.exec);
      queueMicrotask(() => service.settle({ commandId: frame.exec.commandId, exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" }, HOST));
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

describe("a command the agent would drop", () => {
  it("[TC-PDAUTO-492] is answered with an error at once, for whoever sent it, and not sent", async () => {
    const { service, frames } = harness();
    const long = "秘密".repeat(2_049);
    const commands: Array<[string, { command: string; args?: string[]; cwd?: string }]> = [["args.1", { command: "deploy", args: ["ok", long] }], ["cwd", { command: "deploy", cwd: long }], ["command", { command: long }]];
    for (const [where, input] of commands) {
      const refused = await service.run("org", HOST, input).catch((error: unknown) => error);
      expect(refused).toMatchObject({ code: "EXEC_INVALID" });
      expect(String((refused as Error).message)).toContain(`(${where})`);
      expect(String((refused as Error).message)).not.toContain("秘密");
    }
    expect(frames).toEqual([]);
    expect((await service.run("org", HOST, { command: "deploy", args: ["界".repeat(4_096), "😀".repeat(4_096)] })).exitCode).toBe(0);
    expect(frames).toHaveLength(1);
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

describe("a command is answered by the host it was sent to", () => {
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const said = (commandId: string, stdout: string) => ({ commandId, exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false, code: null, message: "" });
  const printed = (commandId: string, seq: number, stdout: string) => ({ commandId, seq, stdout, stderr: "", stdoutCut: false, stderrCut: false });

  it("[TC-PDAUTO-449] another host's result and running output are dropped, and the right host's still count", async () => {
    const sent: string[] = [];
    const registry = { sendToHost: (hostId: string) => { sent.push(hostId); return true; }, commandAbility: () => ({ execOutput: true, jobs: true }) };
    const hosts = { get: async () => ({ id: HOST, enabled: true, capabilities: ["exec"] }) };
    const service = new AgentExecService(registry as unknown as AgentRegistryService, hosts as unknown as HostsService);
    const unclaimed: string[] = [];
    service.onUnclaimed(async (hostId) => { unclaimed.push(hostId); });
    const commandId = "00000000-0000-4000-8000-0000000000d1";
    let answer = "";
    const answered = service.run("org", HOST, { command: "deploy", commandId, liveFor: "step" }).then((result) => { answer = result.stdout; });
    await Bun.sleep(0);
    expect(sent).toEqual([HOST]);

    expect(await service.live.take(OTHER, printed(commandId, 0, "forged\n"))).toBe(false);
    service.settle(said(commandId, "forged"), OTHER);
    service.settle(said(commandId, "forged"));
    await Bun.sleep(0);
    expect([answer, unclaimed]).toEqual(["", []]);

    // What the wrong host said ended nothing: the command is still followed and still waited for.
    expect(await service.live.take(HOST, printed(commandId, 0, "building\n"))).toBe(true);
    expect(service.live.read(commandId).text?.stdout.map((part) => part.text)).toEqual(["building\n"]);
    service.settle(said(commandId, "deployed"), HOST);
    await answered;
    expect(answer).toBe("deployed");
  });

  it("[TC-PDAUTO-621] calls an agent too old only once its hello is in the host's row", async () => {
    const row: { capabilities: readonly string[] } = { capabilities: [] };
    const agent = new ReconnectingAgent(HOST, (_version, capabilities) => { row.capabilities = capabilities; });
    const service = new AgentExecService(agent.registry, { get: async () => ({ id: HOST, enabled: true, ...row }) } as unknown as HostsService);
    const run = (): Promise<unknown> => service.run("org", HOST, { command: "deploy" });
    await expect(run()).rejects.toMatchObject({ code: "HOST_OFFLINE" });
    agent.connect();
    await agent.welcome();
    await agent.hello({ capabilities: ["exec"] });
    await expect(run()).rejects.toMatchObject({ code: "HOST_OFFLINE" });
    await agent.row();
    void run();
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    expect(agent.received.at(-1)).toMatchObject({ type: "exec", exec: { command: "deploy" } });
    await agent.back({ capabilities: [] });
    await expect(run()).rejects.toMatchObject({ code: "HOST_EXEC_UNSUPPORTED" });
    agent.close();
  });
});
