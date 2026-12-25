import { beforeEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer } from "@pdmux/mcp";
import "reflect-metadata";

import { AgentEnrollment } from "../agents/agent-enrollment.entity";
import { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import type { AgentTokensService } from "../agents/agent-tokens.service";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { withPublicToolErrors } from "../mcp/tool-errors";
import type { McpUserIdentity } from "../mcp/user-mcp-keys.service";
import { FakeRepository } from "../testing/fake-repository";
import { VmFleetTools } from "./vm-mcp";
import { ORG, OTHER_ORG, addHost, linkedMachine, providerInput, vmHarness, type VmHarness } from "./testing/vm-harness";

const identity: McpUserIdentity = { keyId: "tok-1", userId: "user-1", organizationId: ORG, tier: "admin", effectiveTier: "admin", keyName: "laptop", canApprove: false, credential: "mcp-token" };
const alice = { id: "user-alice", name: "Alice" };

let harness: VmHarness;
let enrollments: AgentEnrollmentsService;
let enrollmentRows: FakeRepository<AgentEnrollment>;

beforeEach(() => {
  harness = vmHarness();
  enrollmentRows = new FakeRepository<AgentEnrollment>({ consumedAt: null, consumedIp: null, revokedAt: null, tokenId: null, createdByUserId: null, createdAt: new Date() });
  enrollments = new AgentEnrollmentsService(enrollmentRows.asRepository(), harness.hosts, {} as AgentTokensService);
});

/** Calls a tool of the real tool server with an admin token. */
async function call(name: string, args: Record<string, unknown>): Promise<{ failed: boolean; text: string; json: Record<string, unknown> | null }> {
  const vm = new VmFleetTools({ providers: harness.providers, machines: harness.machines, operations: harness.operations, lifecycle: harness.lifecycle }, harness.hosts);
  const gateway = new ApiFleetGateway(identity, { hosts: harness.hosts, enrollments, vm, audit: () => undefined, origin: "https://pdmux.example.test", scopeLabel: "lab" } as never);
  const server = createPdmuxMcpServer({ mode: "fleet", gateway: withPublicToolErrors(gateway), scopeLabel: "lab", origin: "https://pdmux.example.test", tier: "admin" });
  const client = new Client({ name: "test", version: "1" });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  const result = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
  const text = result.content.map((part) => part.text).join("\n");
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A refusal is words, not JSON.
  }
  return { failed: result.isError === true, text, json };
}

async function provider(): Promise<string> {
  return (await harness.providers.create(ORG, providerInput({}))).id;
}

/** A machine pdmux created whose agent never registered, so a new code is offered. */
async function neverRegistered(): Promise<string> {
  harness.enrollment.autoEnroll = false;
  const created = await harness.lifecycle.create(ORG, { providerId: await provider(), label: "Build Box", template: null, cores: 4, memoryMb: 8192, idempotencyKey: "create-key-1" }, alice);
  await harness.operations.settled();
  harness.enrollment.autoEnroll = true;
  harness.driver.calls.length = 0;
  return created.hostId;
}

const machineOf = async (hostId: string) => (await harness.hosts.getView(ORG, hostId)).vm;

describe("MCP attaching a machine", () => {
  it("[TC-PDMCP-385] attaches a machine to a host and answers what it is", async () => {
    const providerId = await provider();
    const host = await addHost(harness, "box");
    harness.driver.add(500, "running");

    const answer = await call("vm_link", { hostId: host.id, providerId, node: "n1", vmid: 500 });

    expect(answer.json).toMatchObject({ name: "vm-500", origin: "linked", externalId: "500", location: "n1" });
    expect(await machineOf(host.id)).toMatchObject({ name: "vm-500" });
  });

  it("[TC-PDMCP-386] refuses what the REST route refuses", async () => {
    const { hostId, providerId } = await linkedMachine(harness, "running");
    const free = await addHost(harness, "free");
    harness.driver.add(501, "stopped", { template: true });
    harness.driver.add(502, "stopped");
    const link = async (host: string, vmid: number) => (await call("vm_link", { hostId: host, providerId, node: "n1", vmid })).text;

    expect(await link(hostId, 502)).toContain("VM_ALREADY_LINKED");
    expect(await link(free.id, 500)).toContain("VM_LINKED_ELSEWHERE");
    expect(await link(free.id, 999)).toContain("VM_NOT_FOUND");
    expect(await link(free.id, 501)).toContain("VM_IS_TEMPLATE");
    expect(await machineOf(free.id)).toBeFalsy();
  });

  it("[TC-PDMCP-387] names the machine a detach would take, and keeps the link", async () => {
    const { hostId } = await linkedMachine(harness, "running");

    const answer = await call("vm_unlink", { hostId });

    expect(answer.json).toMatchObject({ pdmux: "dry-run", willDestroy: [{ type: "vm-link", label: "vm-500" }], retryWith: { hostId, confirm: true } });
    expect(await machineOf(hostId)).toMatchObject({ name: "vm-500" });
  });

  it("[TC-PDMCP-388] removes only the link once confirmed", async () => {
    const { hostId } = await linkedMachine(harness, "running");

    const answer = await call("vm_unlink", { hostId, confirm: true });

    expect(answer.json).toMatchObject({ result: { hostId, name: "vm-500" } });
    expect(await machineOf(hostId)).toBeFalsy();
    expect(harness.driver.calls.filter((entry) => !entry.startsWith("status"))).toEqual([]);
  });

  it("[TC-PDMCP-389] refuses a machine pdmux created, or one that is changing, before asking to confirm", async () => {
    const created = await neverRegistered();
    expect((await call("vm_unlink", { hostId: created })).text).toContain("VM_CREATED_BY_PDMUX");

    harness = vmHarness();
    const { hostId } = await linkedMachine(harness, "running");
    const [row] = await harness.machineRows.find();
    await harness.machineRows.save({ ...row!, operation: "reboot" });
    expect((await call("vm_unlink", { hostId })).text).toContain("VM_OPERATION_IN_PROGRESS");
    expect(await machineOf(hostId)).toBeTruthy();
  });
});

describe("MCP registering a machine's agent again", () => {
  it("[TC-PDMCP-390] says that the machine restarts and which code stops working, and does nothing", async () => {
    const hostId = await neverRegistered();
    const code = await enrollments.create(ORG, hostId, "user-1");
    const minted = harness.enrollment.minted.length;

    const answer = await call("vm_enroll", { hostId });

    expect(answer.json).toMatchObject({ pdmux: "dry-run", retryWith: { hostId, confirm: true } });
    expect(answer.json!.willDestroy).toMatchObject([{ type: "machine-restart", label: "build-box" }, { type: "enrollment-code", id: code.id }]);
    expect(harness.enrollment.minted).toHaveLength(minted);
    expect(harness.driver.calls.filter((entry) => !entry.startsWith("status"))).toEqual([]);
  });

  it("[TC-PDMCP-391] starts once confirmed and answers that the change is in progress", async () => {
    const hostId = await neverRegistered();
    const minted = harness.enrollment.minted.length;

    const answer = await call("vm_enroll", { hostId, confirm: true });

    expect(answer.json).toMatchObject({ result: { operation: { action: "enroll" } } });
    await harness.operations.settled();
    expect(harness.enrollment.minted).toHaveLength(minted + 1);
    expect(harness.driver.calls.some((entry) => entry.startsWith("reboot "))).toBe(true);
  });

  it("[TC-PDMCP-392] leaves a host that receives credentials to a signed-in administrator", async () => {
    const hostId = await neverRegistered();
    const minted = harness.enrollment.minted.length;
    harness.hosts.setCredentialGate({
      writing: (_scopes, work) => work(),
      carrying: async () => [],
      judgeTags: async () => undefined,
      settled: async () => undefined,
      receives: async () => true,
      judgeHandOut: async () => undefined,
    });

    for (const args of [{ hostId }, { hostId, confirm: true }]) {
      expect((await call("vm_enroll", args)).text).toContain("HOST_HOLDS_CREDENTIALS");
    }
    expect(harness.enrollment.minted).toHaveLength(minted);
  });

  it("[TC-PDMCP-393] answers why a host's machine cannot be registered again, before asking to confirm", async () => {
    const bare = await addHost(harness, "bare");
    expect((await call("vm_enroll", { hostId: bare.id })).text).toContain("VM_NOT_LINKED");

    const { hostId } = await linkedMachine(harness, "running");
    expect((await call("vm_enroll", { hostId })).text).toContain("VM_ACTION_NOT_AVAILABLE");

    const elsewhere = await addHost(harness, "elsewhere", OTHER_ORG);
    expect((await call("vm_enroll", { hostId: elsewhere.id, confirm: true })).text).toContain("HOST_NOT_FOUND");

    const [row] = await harness.machineRows.find();
    await harness.machineRows.save({ ...row!, operation: "reboot" });
    expect((await call("vm_enroll", { hostId })).text).toContain("VM_OPERATION_IN_PROGRESS");
  });
});
