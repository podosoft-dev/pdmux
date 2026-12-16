import { describe, expect, it } from "bun:test";
import type { AiPrograms, HookState } from "@pdmux/protocol";
import "reflect-metadata";
import { ApiFleetGateway } from "./fleet-gateway";
import { ApiHostGateway } from "./host-gateway";
import { hostHooksReport } from "./host-hooks-report";
import type { McpUserIdentity } from "./user-mcp-keys.service";

const hookState: HookState = {
  checkedAt: 1_785_000_000,
  programs: [
    { id: "claude", state: "partial", found: 8, expected: 10, version: "2.1.346" },
    { id: "codex", state: "absent", found: 0, expected: 8, version: null },
    { id: "opencode", state: "installed", version: "1.19.6" },
  ],
};
const noCodex: AiPrograms = { checkedAt: 1, programs: [{ id: "claude", version: "2.1.346" }, { id: "opencode", version: "1.19.6" }] };

describe("[TC-PDMCP-126] host_detail carries the hook state", () => {
  it("[TC-PDMCP-126] says an agent that never reported is not reported, and not absent", () => {
    expect(hostHooksReport({ hookState: null, aiPrograms: null })).toEqual({ reported: false, checkedAt: null, programs: [], behind: [], fixCommand: null });
    expect(hostHooksReport(undefined).reported).toBe(false);
  });

  it("[TC-PDMCP-126] reports each program's state, event counts and CLI, and what is behind", () => {
    const report = hostHooksReport({ hookState, aiPrograms: noCodex });
    expect(report.reported).toBe(true);
    expect(report.checkedAt).toBe(1_785_000_000);
    expect(report.programs).toEqual([
      { program: "claude", state: "partial", eventsFound: 8, eventsExpected: 10, cliVersion: "2.1.346", cliFound: true, by: null, reason: null, seenAt: null, needsPerson: true },
      { program: "codex", state: "absent", eventsFound: 0, eventsExpected: 8, cliVersion: null, cliFound: false, by: null, reason: null, seenAt: null, needsPerson: false },
      { program: "opencode", state: "installed", eventsFound: null, eventsExpected: null, cliVersion: "1.19.6", cliFound: true, by: null, reason: null, seenAt: null, needsPerson: false },
    ]);
    // Codex has no CLI on the host: its absent hooks are not a task.
    expect(report.behind).toEqual(["claude"]);
    // An agent that sends none of the new fields is to be updated: there is no command to run.
    expect(report.fixCommand).toBeNull();
  });

  it("[TC-PDMCP-126] gives the full path of the agent's file, and the reason as data, from an agent that installs hooks itself", () => {
    const report = hostHooksReport({
      agentVersion: "0.1.51",
      aiPrograms: noCodex,
      hookState: { checkedAt: 1, bin: "/opt/pdmux/bin/pdmux-agent", programs: [{ id: "claude", state: "absent", reason: "edited", version: "2.1.346" }] },
    });
    expect(report.programs[0]).toMatchObject({ reason: "edited", needsPerson: true });
    expect(report.fixCommand).toBe("/opt/pdmux/bin/pdmux-agent hooks install");
    // Turned off on purpose: nothing for a person to do, so no command.
    const off = hostHooksReport({ agentVersion: "0.1.51", aiPrograms: noCodex, hookState: { checkedAt: 1, programs: [{ id: "claude", state: "absent", reason: "off-org", version: "2.1.346" }] } });
    expect(off.programs[0]?.needsPerson).toBe(false);
    expect(off.fixCommand).toBeNull();
  });

  it("[TC-PDMCP-126] gives no command when nothing is behind", () => {
    const report = hostHooksReport({ hookState: { checkedAt: 1, programs: [{ id: "claude", state: "installed", found: 10, expected: 10, version: "2.1.346" }] }, aiPrograms: null });
    expect(report.behind).toEqual([]);
    expect(report.fixCommand).toBeNull();
  });
});

describe("[TC-PDMCP-126] both gateways put it in host_detail", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const stored = { id: ID, label: "build-01", enabled: true, tags: [], capabilities: [], lastSeenAt: null };
  const hosts = { get: async () => stored, list: async () => [{ ...stored, online: true, hookState, aiPrograms: noCodex }] };

  it("[TC-PDMCP-126] the fleet gateway and the host gateway answer with the same report", async () => {
    const expected = hostHooksReport({ hookState, aiPrograms: noCodex });
    const identity = { keyId: "k", userId: "u", organizationId: "org-a", tier: "admin", effectiveTier: "admin", keyName: "k", canApprove: false, credential: "mcp-token" } as McpUserIdentity;
    const fleet = new ApiFleetGateway(identity, { hosts, origin: "https://pdmux.example.test" } as never);
    const host = new ApiHostGateway({ keyId: "k", hostId: ID, organizationId: "org-a", scopes: [] }, { hosts, audit: () => {} } as never);
    expect((await fleet.detail(ID)).hooks).toEqual(expected);
    expect((await host.detail()).hooks).toEqual(expected);
  });
});
