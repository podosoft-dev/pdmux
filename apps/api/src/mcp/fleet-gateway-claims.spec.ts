import { afterEach, describe, expect, it, mock } from "bun:test";
import "reflect-metadata";

import { AppException } from "../common/app-exception";
import { claimsHarness, HOST_A, HOST_B, HOST_X, ORG, OTHER_ORG, tmux, type ClaimsHarness } from "../claims/testing/claims-harness";
import { ApiFleetGateway } from "./fleet-gateway";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/**
 * The claim tools through a fleet token, over the real claims service and a SQLite database.
 * The guarantee the MCP package cannot test lives here: every call passes the token's scope,
 * so another organization's host or claim is not found.
 */

const open: ClaimsHarness[] = [];
afterEach(async () => {
  for (const harness of open.splice(0)) await harness.close();
});

function identity(tier: McpUserIdentity["effectiveTier"], organizationId = ORG): McpUserIdentity {
  return { keyId: "tok-1", userId: "user-1", organizationId, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
}

async function gateway(tier: McpUserIdentity["effectiveTier"], options: { organizationId?: string; claims?: boolean } = {}) {
  const h = await claimsHarness();
  open.push(h);
  const audit = mock();
  const made = new ApiFleetGateway(identity(tier, options.organizationId), {
    hosts: {} as never,
    hostServices: {} as never,
    metrics: {} as never,
    git: {} as never,
    enrollments: {} as never,
    exec: {} as never,
    updates: {} as never,
    origin: "https://pdmux.example.test",
    scopeLabel: "my fleet",
    audit,
    ...(options.claims === false ? {} : { claims: h.service }),
  });
  return { h, audit, gateway: made };
}

async function refusal(promise: Promise<unknown>): Promise<{ code: string; status?: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppException) return { code: error.code, status: error.statusCode };
    return { code: (error as { code: string }).code };
  }
  throw new Error("expected a refusal");
}

const A3 = { hostId: HOST_A, backend: "tmux" as const, tmuxId: "$3" };

describe("[TC-PDMCP-120] the claim tools stay in the token's organization", () => {
  it("[TC-PDMCP-120] answers another organization's host with the same 404 as a missing one, and lists only its own claims", async () => {
    const { h, gateway: mine } = await gateway("operate");
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_X, [tmux("$3")]);
    await h.service.set(OTHER_ORG, { hostId: HOST_X, backend: "tmux", sessionKey: "$3" }, { repo: "org/app", paths: ["src/**"], stage: "plan" });

    const foreign = { hostId: HOST_X, backend: "tmux" as const, tmuxId: "$3" };
    expect(await refusal(mine.claimSet(foreign, { repo: "org/app", paths: [], stage: "plan" }))).toEqual({ code: "HOST_NOT_FOUND", status: 404 });
    expect(await refusal(mine.claimRelease(foreign, "org/app"))).toEqual({ code: "HOST_NOT_FOUND", status: 404 });
    expect(await refusal(mine.claimCheck({ repo: "org/app", paths: [], asking: foreign }))).toEqual({ code: "HOST_NOT_FOUND", status: 404 });
    expect(await mine.claimsList()).toEqual({ claims: [], seen: { overlaps: [], more: false, freshSec: 0 } });
    expect(await mine.claimCheck({ repo: "org/app", paths: ["src/a.ts"] })).toEqual({ overlaps: [] });
  });
});

describe("[TC-PDMCP-121] setting and releasing need the operate tier, and are audited without patterns", () => {
  it("[TC-PDMCP-121] refuses a read token even when the tool is called anyway", async () => {
    const { h, audit, gateway: read } = await gateway("read");
    await h.report(HOST_A, [tmux("$3")]);
    expect(await refusal(read.claimSet(A3, { repo: "org/app", paths: [], stage: "plan" }))).toEqual({ code: "MCP_TIER_INSUFFICIENT" });
    expect(await refusal(read.claimRelease(A3, "org/app"))).toEqual({ code: "MCP_TIER_INSUFFICIENT" });
    expect(await h.rows()).toEqual([]);
    expect(audit).not.toHaveBeenCalled();
    // Reading is for every tier.
    expect(await read.claimsList()).toEqual({ claims: [], seen: { overlaps: [], more: false, freshSec: 0 } });
  });

  it("[TC-PDMCP-121] sets, overlaps and releases the named session's claim, auditing the repository, issue, stage and count", async () => {
    const { h, audit, gateway: operate } = await gateway("operate");
    await h.report(HOST_A, [tmux("$3")]);
    await h.report(HOST_B, [tmux("$5")]);
    await h.service.set(ORG, { hostId: HOST_B, backend: "tmux", sessionKey: "$5" }, { repo: "org/app", paths: ["src/**"], stage: "review" });
    const result = (await operate.claimSet(A3, { repo: "org/app", issue: "PD-7", paths: ["src/private-idea/**"], stage: "implement" })) as { claim: { id: string }; overlaps: unknown[] };
    expect(result.overlaps).toHaveLength(1);
    expect(audit).toHaveBeenLastCalledWith({
      tool: "claim_set",
      target: { type: "claim", id: result.claim.id },
      metadata: { repo: "org/app", issue: "PD-7", stage: "implement", patterns: 1, hostId: HOST_A, created: true },
    });
    expect(await operate.claimRelease(A3, "ORG/APP")).toEqual({ released: true, claimId: result.claim.id });
    expect(audit).toHaveBeenLastCalledWith({
      tool: "claim_release",
      target: { type: "claim", id: result.claim.id },
      metadata: { repo: "org/app", issue: "PD-7", stage: "implement", patterns: 1, hostId: HOST_A },
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain("private-idea");
    // A native session is named by sessionId; a tmux id alone is not enough.
    expect(await refusal(operate.claimSet({ hostId: HOST_A, backend: "native", tmuxId: "$3" }, { repo: "org/app", paths: [], stage: "plan" }))).toMatchObject({ code: "VALIDATION_FAILED", status: 400 });
  });
});

describe("[TC-PDMCP-122] a server without the claims service says so", () => {
  it("[TC-PDMCP-122] answers CLAIMS_UNAVAILABLE rather than failing on a missing service", async () => {
    const { gateway: none } = await gateway("operate", { claims: false });
    expect(await refusal(none.claimsList())).toEqual({ code: "CLAIMS_UNAVAILABLE" });
    expect(await refusal(none.claimSet(A3, { repo: "org/app", paths: [], stage: "plan" }))).toEqual({ code: "CLAIMS_UNAVAILABLE" });
  });
});

describe("[TC-PDMCP-169] claims_list carries the seen overlaps apart, without Git content for a read token", () => {
  it("[TC-PDMCP-169] asks for the address and the files only above the read tier, in the token's scope", async () => {
    for (const [tier, gitContent] of [["read", false], ["operate", true]] as const) {
      const { h, gateway: made } = await gateway(tier);
      const asked: unknown[] = [];
      h.service.attachSeen({ list: async (organizationId: string, reader: { gitContent: boolean }) => (asked.push([organizationId, reader]), { overlaps: [], more: true, freshSec: 300 }) } as never);
      expect(await made.claimsList()).toEqual({ claims: [], seen: { overlaps: [], more: true, freshSec: 300 } });
      expect(asked).toEqual([[ORG, { gitContent }]]);
    }
  });
});
