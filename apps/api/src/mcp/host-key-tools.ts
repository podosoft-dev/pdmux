import type { DestroyPlan, PdmuxHostKeyGateway } from "@pdmux/mcp";

import type { AgentRegistryService } from "../agents/agent-registry.service";
import type { AgentTokensService, AgentTokenView } from "../agents/agent-tokens.service";
import type { HostsService } from "../hosts/hosts.service";
import type { HostMcpKeysService, McpKeyView } from "./host-mcp-keys.service";

/** What these tools need beyond what the fleet gateway already holds. */
export interface FleetHostKeyDeps {
  tokens: Pick<AgentTokensService, "list" | "one" | "revoke">;
  mcpKeys: Pick<HostMcpKeysService, "list" | "one" | "revoke">;
  agents: Pick<AgentRegistryService, "isConnected" | "connectedTokenId">;
}

type AuditEntry = { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> };

/** The start of a key is part of the secret: a tool answers none of it. */
function withoutPrefix({ keyPrefix: _part, ...key }: McpKeyView): Omit<McpKeyView, "keyPrefix"> {
  return key;
}

/**
 * The token and MCP key routes of a host as tools: the same services and refusals.
 *
 * ⚠ A READ IS THE PERSON'S RIGHT, A REVOKE THE ADMIN TIER AS WELL, as the routes have it.
 */
export class ApiHostKeyTools implements PdmuxHostKeyGateway {
  constructor(private readonly deps: {
    scope: string;
    hosts: Pick<HostsService, "get">;
    keys: FleetHostKeyDeps | null;
    mayRead: () => Promise<void>;
    administer: (tool: string) => Promise<void>;
    audit: (entry: AuditEntry) => void;
  }) {}

  private get keys(): FleetHostKeyDeps {
    if (!this.deps.keys) throw Object.assign(new Error("Host tokens cannot be managed from this server's MCP endpoint"), { code: "HOST_KEY_TOOLS_UNAVAILABLE" });
    return this.deps.keys;
  }

  async tokens(hostId: string): Promise<unknown> {
    await this.deps.mayRead();
    return this.keys.tokens.list(this.deps.scope, hostId);
  }

  async mcpKeys(hostId: string): Promise<unknown> {
    await this.deps.mayRead();
    return (await this.keys.mcpKeys.list(this.deps.scope, hostId)).map(withoutPrefix);
  }

  async tokenRevokePlan(hostId: string, tokenId: string): Promise<DestroyPlan> {
    await this.deps.administer("host_token_revoke");
    const token = await this.keys.tokens.one(this.deps.scope, hostId, tokenId);
    const host = await this.deps.hosts.get(this.deps.scope, token.hostId, true);
    this.planned("host_token_revoke", "agent-token", token.id, token.name, host.id);
    return {
      willDestroy: [
        { type: "agent-token", id: token.id, label: token.name, note: token.revokedAt ? "already revoked" : "revoked for good: an agent that presents it is refused from now on" },
        { type: "live-connection", id: host.id, label: host.label, note: this.connectionNote(host.id, token) },
      ],
      reversible: false,
      retryWith: { hostId, tokenId, confirm: true },
    };
  }

  async tokenRevoke(hostId: string, tokenId: string): Promise<unknown> {
    await this.deps.administer("host_token_revoke");
    const { id, name, revokedAt } = await this.keys.tokens.revoke(this.deps.scope, hostId, tokenId);
    this.done("host_token_revoke", "agent-token", id, name, hostId);
    return { id, name, revokedAt };
  }

  async mcpKeyRevokePlan(hostId: string, keyId: string): Promise<DestroyPlan> {
    await this.deps.administer("host_mcp_key_revoke");
    const key = await this.keys.mcpKeys.one(this.deps.scope, hostId, keyId);
    this.planned("host_mcp_key_revoke", "mcp-key", key.id, key.label, key.hostId);
    return {
      willDestroy: [{
        type: "mcp-key", id: key.id, label: key.label,
        note: key.revokedAt ? "already revoked" : `revoked for good: the coding CLI that uses it loses its access to pdmux. Last used: ${key.lastUsedAt ?? "never"}`,
      }],
      reversible: false,
      retryWith: { hostId, keyId, confirm: true },
    };
  }

  async mcpKeyRevoke(hostId: string, keyId: string): Promise<unknown> {
    await this.deps.administer("host_mcp_key_revoke");
    const { id, label, revokedAt } = await this.keys.mcpKeys.revoke(this.deps.scope, hostId, keyId);
    this.done("host_mcp_key_revoke", "mcp-key", id, label, hostId);
    return { id, label, revokedAt };
  }

  private connectionNote(hostId: string, token: AgentTokenView): string {
    // ⚠ ONLY THIS PROCESS'S CONNECTIONS ARE KNOWN HERE: the host may be connected through another one.
    if (!this.keys.agents.isConnected(hostId)) return "no connection of the host is held where this call was answered, so none is cut here: an agent that presents this token is refused the next time it connects, and stays off until a new one is installed";
    return this.keys.agents.connectedTokenId(hostId) === token.id
      ? "the host is connected NOW with this token: it is cut off at once and stays off until a person installs a new one"
      : "the host is connected now with another token, so this revocation does not cut it off";
  }

  private planned(tool: string, type: string, id: string, label: string, hostId: string): void {
    this.deps.audit({ tool, target: { type, id, label }, metadata: { hostId, dryRun: true, confirmed: false } });
  }

  private done(tool: string, type: string, id: string, label: string, hostId: string): void {
    this.deps.audit({ tool, target: { type, id, label }, metadata: { hostId, dryRun: false, confirmed: true } });
  }
}
