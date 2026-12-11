import { describe, expect, it, mock } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AppException } from "@podosoft/podokit-contracts";
import { checkedApiKeyRequest, type ApiKeyIdentity } from "../auth/api-keys";
import { ApiKeyScopeRegistry } from "../core/services";
import type { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import type { AgentExecService } from "../agents/agent-exec.service";
import type { AgentUpdateService } from "../agents/agent-update.service";
import type { FleetSettingsService } from "../fleet/fleet-settings.service";
import type { GitService } from "../git/git.service";
import type { HostsService } from "../hosts/hosts.service";
import type { HostServicesService } from "../hosts/host-services.service";
import type { MetricsService } from "../metrics/metrics.service";
import type { HostMcpKeysService } from "./host-mcp-keys.service";
import { McpAuthService } from "./mcp-auth.service";
import { McpController } from "./mcp.controller";
import type { McpTier } from "./mcp-tier";
import {
  MCP_TIER_OF_KEY,
  PodokitKeyIdentities,
  WORKFLOW_APPROVE_SCOPE,
  looksLikePodokitKey,
  registerPdmuxKeyScopes,
  type PodokitKeyVerifier,
} from "./podokit-key-identity";
import type { UserMcpKeysService } from "./user-mcp-keys.service";

const KEY = "pdk_live0123456789abcdefghij";

function key(overrides: Partial<ApiKeyIdentity> = {}): ApiKeyIdentity {
  return { keyId: "key-1", name: "laptop agent", userId: "user-1", tier: "write", scopes: [], organizationId: null, ...overrides };
}

function identities(
  verify: PodokitKeyVerifier,
  ceiling: McpTier | null = "admin",
  serverAdmin: () => boolean = () => true,
): { identities: PodokitKeyIdentities; ceilingFor: ReturnType<typeof mock>; isServerAdmin: ReturnType<typeof mock> } {
  const ceilingFor = mock(async (_userId: string, _scopeId: string): Promise<McpTier | null> => ceiling);
  const isServerAdmin = mock(async (_userId: string): Promise<boolean> => serverAdmin());
  return { identities: new PodokitKeyIdentities({ ceilingFor, isServerAdmin }, verify), ceilingFor, isServerAdmin };
}

describe("[TC-PDMCP-080] a PodoKit API key reaches MCP at its tier, capped by its person's authority now", () => {
  it("maps read to read, write to operate and admin to admin", async () => {
    expect(MCP_TIER_OF_KEY).toEqual({ read: "read", write: "operate", admin: "admin" });
    for (const [tier, mcp] of [["read", "read"], ["write", "operate"], ["admin", "admin"]] as const) {
      const { identities: keys } = identities(async () => key({ tier }));
      expect(await keys.authenticate(KEY)).toMatchObject({ tier: mcp, effectiveTier: mcp, credential: "api-key" });
    }
  });

  it("weakens a demoted owner's admin key instead of refusing it, and refuses one who lost the scope", async () => {
    const operate = identities(async () => key({ tier: "admin" }), "operate");
    expect(await operate.identities.authenticate(KEY)).toMatchObject({ tier: "admin", effectiveTier: "operate" });
    const read = identities(async () => key({ tier: "admin" }), "read");
    expect(await read.identities.authenticate(KEY)).toMatchObject({ tier: "admin", effectiveTier: "read" });
    // The ceiling caps; it never raises.
    const raised = identities(async () => key({ tier: "read" }), "admin");
    expect(await raised.identities.authenticate(KEY)).toMatchObject({ effectiveTier: "read" });
    expect(await identities(async () => key({ tier: "admin" }), null).identities.authenticate(KEY)).toBeNull();
  });

  it("acts in the key's organization, or in its person's own machines when it has none", async () => {
    const personal = identities(async () => key({ organizationId: null }));
    expect(await personal.identities.authenticate(KEY)).toMatchObject({ organizationId: "personal:user-1", keyId: "key-1", keyName: "laptop agent" });
    expect(personal.ceilingFor).toHaveBeenCalledWith("user-1", "personal:user-1");
    const org = identities(async () => key({ organizationId: "org-7" }));
    expect(await org.identities.authenticate(KEY)).toMatchObject({ organizationId: "org-7" });
    expect(org.ceilingFor).toHaveBeenCalledWith("user-1", "org-7");
  });
});

describe("[TC-PDMCP-081] every refused key is the same 401", () => {
  function controller(auth: McpAuthService, mcpUserTokens = true): McpController {
    return new McpController(
      auth,
      { list: async () => [] } as unknown as HostsService,
      { resolve: async () => ({ mcpUserTokens }) } as unknown as FleetSettingsService,
      {} as HostServicesService,
      {} as MetricsService,
      {} as GitService,
      {} as AgentEnrollmentsService,
      {} as AgentExecService,
      {} as AgentUpdateService,
      async () => true,
    );
  }
  const post = (credential: string): Request =>
    new Request("https://pdmux.example.com/mcp", { method: "POST", headers: { authorization: `Bearer ${credential}` } });
  const authWith = (verify: PodokitKeyVerifier): McpAuthService =>
    new McpAuthService({} as HostMcpKeysService, {} as UserMcpKeysService, identities(verify).identities);

  it("answers unknown, expired or disabled keys and refused accounts alike", async () => {
    // PodoKit's resolver answers null for an unknown, disabled, expired or tierless key.
    const unknown = await controller(authWith(async () => null)).handle(post(KEY));
    expect(unknown.status).toBe(401);
    // ...and API_KEY_FORBIDDEN for a banned or pending account, or one that left the organization.
    const forbidden = await controller(authWith(async () => {
      throw new AppException("API_KEY_FORBIDDEN", "This API key cannot be used.", 403, { reason: "banned" });
    })).handle(post(KEY));
    expect(forbidden.status).toBe(401);
    expect(await forbidden.json()).toEqual(await unknown.json());
  });

  it("lets a failed read through, so an outage never reads as a bad key", async () => {
    const outage = new Error("database unavailable");
    await expect(controller(authWith(async () => { throw outage; })).handle(post(KEY))).rejects.toBe(outage);
  });

  it("never looks up a string that is not a key, and leaves the other credentials to their services", async () => {
    const verify = mock(async (): Promise<ApiKeyIdentity | null> => key());
    const user = mock(async () => null);
    const auth = new McpAuthService({} as HostMcpKeysService, { authenticate: user } as unknown as UserMcpKeysService, identities(verify).identities);
    for (const credential of ["pdk_", "pdk", "pdkx_abc", "secret"]) {
      expect((await controller(auth).handle(post(credential))).status).toBe(401);
    }
    expect(await auth.authenticate("pdmux_usr_0123456789abcdef0123456789abcdef")).toBeNull();
    expect(user).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    expect(looksLikePodokitKey(KEY)).toBe(true);
    // Without the adapter (the desktop shell) a key is just an unknown string.
    expect(await new McpAuthService({} as HostMcpKeysService, {} as UserMcpKeysService).authenticate(KEY)).toBeNull();
  });

  it("[TC-PDMCP-082] is followed by the fleet's switch for account credentials, which covers a key too", async () => {
    const response = await controller(authWith(async () => key()), false).handle(post(KEY));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: "Fleet-wide MCP tokens are disabled for this fleet" } });
  });
});

describe("[TC-PDMCP-083] only a key a server administrator gave the workflow:approve scope answers approvals", () => {
  it("sets canApprove from the scope of an administrator's key and nothing else", async () => {
    const cases: Array<[string[], ApiKeyIdentity["tier"], boolean]> = [
      [[], "admin", false],
      [["other:scope"], "write", false],
      [[WORKFLOW_APPROVE_SCOPE], "write", true],
      [[WORKFLOW_APPROVE_SCOPE], "read", true],
    ];
    for (const [scopes, tier, canApprove] of cases) {
      expect(await identities(async () => key({ scopes, tier })).identities.authenticate(KEY)).toMatchObject({ canApprove });
    }
  });

  it("stops counting the scope the moment its person is no longer a server administrator", async () => {
    let admin = true;
    const { identities: keys, isServerAdmin } = identities(async () => key({ scopes: [WORKFLOW_APPROVE_SCOPE] }), "admin", () => admin);
    expect(await keys.authenticate(KEY)).toMatchObject({ canApprove: true });
    admin = false;
    // The key still works at its tier; it only stops deciding.
    expect(await keys.authenticate(KEY)).toMatchObject({ canApprove: false, effectiveTier: "operate" });
    admin = true;
    expect(await keys.authenticate(KEY)).toMatchObject({ canApprove: true });
    expect(isServerAdmin).toHaveBeenCalledWith("user-1");
    // A key without the scope never costs the read.
    const plain = identities(async () => key());
    await plain.identities.authenticate(KEY);
    expect(plain.isServerAdmin).not.toHaveBeenCalled();
  });

  it("is a scope only an administrator can give, which PodoKit enforces when the key is made", () => {
    const registry = new ApiKeyScopeRegistry();
    registerPdmuxKeyScopes(registry);
    expect(registry.list()).toEqual([{ id: "workflow:approve", labelKey: "workflows.scopes.approve", adminOnly: true }]);
    const request = { name: "approver", tier: "write" as const, scopes: [WORKFLOW_APPROVE_SCOPE] };
    expect(() => checkedApiKeyRequest(request, registry, false)).toThrow(expect.objectContaining({ code: "ADMIN_REQUIRED", statusCode: 403 }));
    expect(checkedApiKeyRequest(request, registry, true)).toEqual([WORKFLOW_APPROVE_SCOPE]);
  });
});

describe("[TC-PDMCP-084] an MCP client with a PodoKit key", () => {
  async function connect(scopes: string[]): Promise<{ client: Client; list: ReturnType<typeof mock> }> {
    const list = mock(async (_scope: string) => [{ id: "11111111-1111-4111-8111-111111111111", label: "build-01", online: true, tags: [] }]);
    const auth = new McpAuthService(
      {} as HostMcpKeysService,
      {} as UserMcpKeysService,
      identities(async (plaintext) => (plaintext === KEY ? key({ scopes }) : null), "operate").identities,
    );
    const controller = new McpController(
      auth,
      { list } as unknown as HostsService,
      { resolve: async () => ({ mcpUserTokens: true }) } as unknown as FleetSettingsService,
      {} as HostServicesService,
      {} as MetricsService,
      {} as GitService,
      {} as AgentEnrollmentsService,
      {} as AgentExecService,
      {} as AgentUpdateService,
      async () => true,
    );
    const client = new Client({ name: "pdmux-key-spec", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL("https://pdmux.example.com/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${KEY}` } },
      fetch: (input, init) => controller.handle(new Request(input, init)),
    }));
    return { client, list };
  }

  const whoami = async (client: Client): Promise<{ tier: string; canApprove: boolean }> => {
    const result = await client.callTool({ name: "pdmux_whoami", arguments: {} });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { tier: string; canApprove: boolean };
  };

  it("lists the tools of its effective tier and calls one in its person's scope", async () => {
    const { client, list } = await connect([WORKFLOW_APPROVE_SCOPE]);
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("session_send_keys");
      expect(tools).not.toContain("app_flags_set");
      // A write key is operate; the person's ceiling here is operate too.
      expect(await whoami(client)).toMatchObject({ tier: "operate", canApprove: true });
      const result = await client.callTool({ name: "hosts_list", arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(JSON.stringify(result.content)).toContain("build-01");
      expect(list).toHaveBeenCalledWith("personal:user-1");
    } finally {
      await client.close();
    }
  });

  it("refuses a decision from a key without the scope, before the gateway", async () => {
    const { client } = await connect([]);
    try {
      expect(await whoami(client)).toMatchObject({ canApprove: false });
      const refused = await client.callTool({ name: "workflow_approval_decide", arguments: { stepId: "s-1", option: "ship" } });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("APPROVAL_KEY_NOT_ALLOWED");
    } finally {
      await client.close();
    }
  });
});
