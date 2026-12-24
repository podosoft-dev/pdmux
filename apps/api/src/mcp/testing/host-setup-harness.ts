import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPdmuxMcpServer, type PdmuxTier } from "@pdmux/mcp";
import type { DataSource } from "typeorm";

import { AgentEnrollment } from "../../agents/agent-enrollment.entity";
import { AgentEnrollmentsService } from "../../agents/agent-enrollments.service";
import type { AgentTokensService } from "../../agents/agent-tokens.service";
import { collectNow, type CollectTarget } from "../../agents/collect-now";
import { FleetSetting } from "../../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../../fleet/fleet-settings.service";
import { HostGitRoot } from "../../hosts/host-git-root.entity";
import { HostGitRootsService } from "../../hosts/host-git-roots.service";
import { HostService } from "../../hosts/host-service.entity";
import { HostServicesService } from "../../hosts/host-services.service";
import { Host } from "../../hosts/host.entity";
import { HostsService } from "../../hosts/hosts.service";
import { CloudflareClient } from "../../integrations/cloudflare.client";
import { CloudflareService } from "../../integrations/cloudflare.service";
import { ExposureNames } from "../../integrations/exposure-names";
import { HostConnector } from "../../integrations/host-connector.entity";
import { IntegrationConnection } from "../../integrations/integration-connection.entity";
import { ServiceExposure } from "../../integrations/service-exposure.entity";
import { fakeAgentReleases } from "../../testing/fake-agent-releases";
import { fakeDataSource } from "../../testing/fake-data-source";
import { FakeRepository } from "../../testing/fake-repository";
import { VmProvider } from "../../vm/vm-provider.entity";
import { ApiFleetGateway, type FleetVmTools } from "../fleet-gateway";
import { withPublicToolErrors } from "../tool-errors";
import type { McpUserIdentity } from "../user-mcp-keys.service";

export const ORG = "org-a";
export const OTHER_ORG = "org-b";
export const CLOUDFLARE_TOKEN = "cloudflare-api-token-for-test";
export const TUNNEL_TOKEN = "cloudflare-tunnel-token-for-test";

export type AuditEntry = { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> };

export interface ToolAnswer {
  failed: boolean;
  text: string;
  /** The answer read as JSON, or null when it is a refusal's words. */
  json: Record<string, unknown> | null;
}

export function identity(tier: PdmuxTier, organizationId = ORG): McpUserIdentity {
  return { keyId: "tok-1", userId: "user-1", organizationId, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
}

/**
 * The fleet tools over the real host, service, folder, enrollment and Cloudflare services, on
 * rows kept in memory. Only Cloudflare's API and the agent's socket are stood in for.
 */
export function hostSetupHarness(options: { vm?: FleetVmTools } = {}) {
  process.env.BETTER_AUTH_SECRET = "host-setup-test-secret-at-least-32-characters";
  const hostRows = new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true });
  const serviceRows = new FakeRepository<HostService>({ sortOrder: 0, probe: "tcp", path: "/", enabled: true });
  const rootRows = new FakeRepository<HostGitRoot>({ sortOrder: 0, enabled: true });
  const settings = new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository());
  const hosts = new HostsService(hostRows.asRepository(), serviceRows.asRepository(), rootRows.asRepository(), settings, fakeAgentReleases(), fakeDataSource());
  const hostServices = new HostServicesService(serviceRows.asRepository(), hosts);
  const gitRoots = new HostGitRootsService(rootRows.asRepository(), hosts);
  const pushed: string[] = [];
  hostServices.setChangeListener((hostId) => void pushed.push(`services ${hostId}`));
  gitRoots.setChangeListener((hostId) => void pushed.push(`roots ${hostId}`));

  const enrollmentRows = new FakeRepository<AgentEnrollment>({ consumedAt: null, consumedIp: null, revokedAt: null, tokenId: null, createdByUserId: null, createdAt: new Date() });
  const enrollments = new AgentEnrollmentsService(enrollmentRows.asRepository(), hosts, {} as AgentTokensService);

  const stamp = { createdAt: new Date("2026-09-01T00:00:00Z"), updatedAt: new Date("2026-09-01T00:00:00Z") };
  const connections = new FakeRepository<IntegrationConnection>({ enabled: true, ...stamp });
  const connectors = new FakeRepository<HostConnector>({ ...stamp });
  const exposureRows = new FakeRepository<ServiceExposure>({ ...stamp });
  const vmProviders = new FakeRepository<VmProvider>();
  const db = {
    options: { type: "better-sqlite3" },
    getRepository: (entity: unknown) => (entity === VmProvider ? vmProviders : exposureRows).asRepository(),
  } as unknown as DataSource;
  const provider: { calls: string[]; fail: ((method: string, path: string) => boolean) | null } = { calls: [], fail: null };
  const ok = (result: unknown): Response => Response.json({ success: true, result });
  let made = 0;
  const requestFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = init?.method ?? "GET";
    provider.calls.push(`${method} ${url.pathname}`);
    if (provider.fail?.(method, url.pathname)) return Response.json({ success: false, errors: [{ code: 1 }] }, { status: 502 });
    if (url.pathname === "/client/v4/zones") return ok([{ id: "zone-1", name: "example.com", account: { id: "account-1", name: "Example" } }]);
    if (url.pathname.endsWith("/access/policies")) return ok([{ id: "policy-1", name: "Team members" }]);
    if (url.pathname.endsWith("/cfd_tunnel") && method === "POST") return ok({ id: `tunnel-${(made += 1)}`, token: TUNNEL_TOKEN });
    if (url.pathname.endsWith("/access/apps") && method === "POST") return ok({ id: `app-${(made += 1)}` });
    if (url.pathname.endsWith("/dns_records") && method === "POST") return ok({ id: `dns-${(made += 1)}` });
    return ok({});
  };
  const cloudflare = new CloudflareService(
    connections.asRepository(), connectors.asRepository(), exposureRows.asRepository(), hosts, hostServices,
    new ExposureNames(db, {}), (token) => new CloudflareClient(token, requestFetch as typeof fetch),
  );
  cloudflare.connect();

  const online = new Set<string>();
  const sent: Array<{ hostId: string; frame: unknown }> = [];
  const acked: string[] = [];
  const agent = {
    agentRegistry: { isConnected: (hostId: string) => online.has(hostId), sendToHost: (hostId: string, frame: unknown) => sent.push({ hostId, frame }) > 0 },
    agentAck: { ackAllRepos: async (hostId: string) => { acked.push(`${hostId} after ${sent.length}`); return 3; } },
  };
  const audits: AuditEntry[] = [];

  const gateway = (tier: PdmuxTier, organizationId = ORG): ApiFleetGateway =>
    new ApiFleetGateway(identity(tier, organizationId), {
      hosts, hostServices, enrollments, vm: options.vm ?? null,
      setup: { gitRoots, cloudflare, collect: (hostId: string, what: CollectTarget) => collectNow(agent, hostId, what) },
      audit: (entry: AuditEntry) => audits.push(entry),
      origin: "https://pdmux.example.test",
      scopeLabel: "lab",
    } as never);

  /** A client of the real tool server, as a token of this tier sees it. */
  async function client(tier: PdmuxTier): Promise<Client> {
    const server = createPdmuxMcpServer({ mode: "fleet", gateway: withPublicToolErrors(gateway(tier)), scopeLabel: "lab", origin: "https://pdmux.example.test", tier });
    const connected = new Client({ name: "test", version: "1" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(far), connected.connect(near)]);
    return connected;
  }

  async function call(name: string, args: Record<string, unknown>, tier: PdmuxTier = "admin"): Promise<ToolAnswer> {
    const result = (await (await client(tier)).callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    const text = result.content.map((part) => part.text).join("\n");
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // A refusal is words, not JSON.
    }
    return { failed: result.isError === true, text, json };
  }

  /** A host whose agent can run a tunnel connector, in the token's scope or another. */
  async function addHost(label: string, organizationId = ORG): Promise<string> {
    const host = await hosts.create(organizationId, { label });
    await hostRows.save({ ...host, connectorCapabilities: { cloudflared: true } });
    return host.id;
  }

  const connectCloudflare = (): Promise<unknown> =>
    cloudflare.put(ORG, { apiToken: CLOUDFLARE_TOKEN, zoneId: "zone-1", baseDomain: "apps.example.com", accessPolicyId: "policy-1" });

  return { hosts, hostServices, gitRoots, cloudflare, enrollments, enrollmentRows, exposureRows, serviceRows, rootRows, hostRows, provider, pushed, online, sent, acked, audits, gateway, client, call, addHost, connectCloudflare };
}

export type HostSetupHarness = ReturnType<typeof hostSetupHarness>;
