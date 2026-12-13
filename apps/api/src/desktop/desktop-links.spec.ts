import { afterEach, describe, expect, it } from "bun:test";
import { IsNull, type DataSource, type Repository } from "typeorm";
import { AgentDisconnectService } from "../agents/agent-disconnect.service";
import { AgentRegistryService } from "../agents/agent-registry.service";
import { AgentToken } from "../agents/agent-token.entity";
import { buildAgentConfig } from "../agents/agent-config.service";
import { AgentTokensService } from "../agents/agent-tokens.service";
import type { AuthSession } from "../auth/auth.service";
import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import { FLEET_SETTING_DEFAULTS } from "../fleet/fleet-settings";
import type { HostGitRoot } from "../hosts/host-git-root.entity";
import type { HostService } from "../hosts/host-service.entity";
import type { Host } from "../hosts/host.entity";
import type { HostsService } from "../hosts/hosts.service";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { FakeRepository } from "../testing/fake-repository";
import { DesktopLink } from "./desktop-link.entity";
import { DesktopLinks } from "./desktop-links";
import { DesktopRecord } from "./desktop-record.entity";
import { DesktopService } from "./desktop.service";

const DEVICE = "8e8ad960-f364-4ee6-a13d-c4ec06d696f7";
const OTHER_DEVICE = "1b0f1c0e-1111-4111-8111-111111111111";
const KEY = `host:${DEVICE}:127e5a71-f95f-4f69-9a3a-6e0151eecf62`;
const SHARED = "e46eb41f-bff6-4ed3-9f6c-72f4ef16f9b1";
const NATIVE = "b64bfc10-f407-4ada-b877-a1cd002f85cb";
const VALUE = {
  label: "Studio Mac", address: null, description: null, tags: ["desk"], sortOrder: 0, enabled: true,
  services: [{ id: "6c0f0a39-6f43-4b1e-9d0f-6c3d2c1b0a01", label: "web", port: 5173, probe: "http", path: "/", urlTemplate: null, sortOrder: 0, enabled: true }],
  roots: [{ id: "6c0f0a39-6f43-4b1e-9d0f-6c3d2c1b0a02", path: "~/code", sortOrder: 0, enabled: true }],
};

function session(userId: string, sessionId: string | null = "auth-session-1"): AuthSession {
  return { user: { id: userId, role: "admin" }, session: { id: sessionId, activeOrganizationId: "org" } } as unknown as AuthSession;
}

interface Rig {
  links: DesktopLinks;
  linkRows: Repository<DesktopLink>;
  tokens: AgentTokensService;
  registry: AgentRegistryService;
  alive: Set<string>;
  closes: { code: number | undefined; reason: string | undefined }[];
  children: { services: Partial<HostService>[]; roots: Partial<HostGitRoot>[] };
}

let source: DataSource | undefined;
afterEach(async () => { if (source?.isInitialized) await source.destroy(); source = undefined; });

async function rig(): Promise<Rig> {
  source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  const records = source.getRepository(DesktopRecord);
  const linkRows = source.getRepository(DesktopLink);
  const registry = new AgentRegistryService();
  const hosts = { get: async (_scope: string, id: string) => ({ id }) } as unknown as HostsService;
  const tokens = new AgentTokensService(new FakeRepository<AgentToken>({ lastUsedAt: null, revokedAt: null, createdAt: new Date() }).asRepository(), hosts, new AgentDisconnectService(hosts, registry));
  const children: Rig["children"] = { services: [], roots: [] };
  // In-memory stand-ins for the host's own service and Git root rows.
  const store = <T extends { id?: string }>(rows: T[]) => ({
    list: async () => [...rows],
    create: async (_scope: string, hostId: string, input: Partial<T>, id: string) => { rows.push({ ...input, id, hostId } as unknown as T); },
    update: async (_scope: string, _hostId: string, id: string, input: Partial<T>) => { Object.assign(rows.find(row => row.id === id)!, input); },
    remove: async (_scope: string, _hostId: string, id: string) => { rows.splice(rows.findIndex(row => row.id === id), 1); },
  });
  const pdmux = { hosts, agentTokens: tokens, agentRegistry: registry, hostServices: store(children.services), hostGitRoots: store(children.roots) } as unknown as PdmuxServices;
  const desktop = new DesktopService(pdmux, records);
  await records.save(records.create({ id: "shared", scopeId: "org", userId: "owner", key: KEY, kind: "host", origin: DEVICE, connectionKey: "", hostId: SHARED, value: VALUE, cachedView: null }));
  await records.save(records.create({ id: "native", scopeId: "org", userId: "owner", key: `host:server:${NATIVE}`, kind: "host", origin: "server", connectionKey: "", hostId: NATIVE, value: VALUE, cachedView: null }));
  const alive = new Set(["auth-session-1"]);
  const links = new DesktopLinks(desktop, records, linkRows, async (id) => alive.has(id));
  const closes: Rig["closes"] = [];
  return { links, linkRows, tokens, registry, alive, closes, children };
}

/** A socket in the registry, as the gateway registers an accepted agent. */
function connect(r: Rig, hostId: string, tokenId: string): void {
  r.registry.register(hostId, { send: () => undefined, close: (code?: number, reason?: string) => { r.closes.push({ code, reason }); } }, tokenId);
}

async function tokenIdOf(r: Rig, hostId: string): Promise<string> {
  return (await r.linkRows.findOneByOrFail({ hostId, revokedAt: IsNull() })).tokenId;
}

describe("[TC-NEW-B2-1] a desktop links only the host it shares", () => {
  it("mints a token for its own row and refuses any other row, device or user", async () => {
    const r = await rig();
    const minted = await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
    expect(minted.hostId).toBe(SHARED);
    expect(minted.token.length).toBeGreaterThan(20);
    const row = await r.linkRows.findOneByOrFail({ hostId: SHARED });
    expect(row).toMatchObject({ deviceId: DEVICE, recordKey: KEY, userId: "owner", authSessionId: "auth-session-1", revokedAt: null });
    await expect(r.links.mint(session("owner"), { deviceId: OTHER_DEVICE, key: KEY })).rejects.toMatchObject({ code: "DESKTOP_LINK_DENIED", statusCode: 403 });
    await expect(r.links.mint(session("someone-else"), { deviceId: DEVICE, key: KEY })).rejects.toMatchObject({ code: "DESKTOP_LINK_DENIED", statusCode: 403 });
    await expect(r.links.mint(session("owner"), { deviceId: DEVICE, key: `host:server:${NATIVE}` })).rejects.toMatchObject({ code: "DESKTOP_LINK_DENIED", statusCode: 403 });
    await expect(r.links.mint(session("owner"), { deviceId: DEVICE, key: `host:${DEVICE}:missing` })).rejects.toMatchObject({ code: "HOST_NOT_FOUND", statusCode: 404 });
    // A session without its own id (a personal API key's) cannot link.
    await expect(r.links.mint(session("owner", null), { deviceId: DEVICE, key: KEY })).rejects.toMatchObject({ code: "DESKTOP_LINK_DENIED" });
  });
});

describe("[TC-NEW-B2-2] only a live desktop link connects an agent to a shared row", () => {
  it("admits the link, refuses ordinary tokens there, and refuses the link anywhere else", async () => {
    const r = await rig();
    await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
    const linkToken = await tokenIdOf(r, SHARED);
    const shared = { id: SHARED, organizationId: "org" } as Host;
    const native = { id: NATIVE, organizationId: "org" } as Host;
    await r.links.admit(shared, linkToken);
    await expect(r.links.admit(shared, crypto.randomUUID())).rejects.toMatchObject({ code: "DESKTOP_OPERATION_DENIED", statusCode: 403 });
    await expect(r.links.admit(native, linkToken)).rejects.toMatchObject({ code: "DESKTOP_OPERATION_DENIED", statusCode: 403 });
    await r.links.admit(native, crypto.randomUUID());
  });
});

describe("[TC-NEW-B2-3] a revoked link is told so, in words only this refusal uses", () => {
  it("closes the agent with 4005 and answers its reconnects with 410 DESKTOP_LINK_REVOKED", async () => {
    const r = await rig();
    const first = await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
    const firstHash = (await r.linkRows.findOneByOrFail({ hostId: SHARED })).tokenHash;
    connect(r, SHARED, await tokenIdOf(r, SHARED));

    // A newer link replaces the old one.
    await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
    expect(r.closes).toEqual([{ code: 4005, reason: "desktop link revoked" }]);
    expect(await r.links.revoked(firstHash)).toBe(true);
    expect(await r.tokens.resolveOrReason(first.token)).toMatchObject({ refusal: "revoked", hostId: SHARED });
    expect(await r.links.revoked("0".repeat(64))).toBe(false);
  });

  it("ends the link on DELETE, on host deletion and when the desktop signs out", async () => {
    for (const end of ["delete", "host", "sign-out"] as const) {
      const r = await rig();
      await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
      connect(r, SHARED, await tokenIdOf(r, SHARED));
      if (end === "delete") await r.links.revoke(session("owner"), { deviceId: DEVICE, key: KEY });
      if (end === "host") await r.links.revokeHost(SHARED);
      if (end === "sign-out") { r.alive.clear(); expect(await r.links.sweep()).toBe(1); }
      expect({ end, closes: r.closes }).toEqual({ end, closes: [{ code: 4005, reason: "desktop link revoked" }] });
      expect(await r.linkRows.countBy({ revokedAt: IsNull() })).toBe(0);
      await source?.destroy();
    }
  });

  it("refuses a reconnect after sign-out even before the sweep ran", async () => {
    const r = await rig();
    await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
    const tokenId = await tokenIdOf(r, SHARED);
    r.alive.clear();
    await expect(r.links.admit({ id: SHARED, organizationId: "org" } as Host, tokenId)).rejects.toMatchObject({ code: "DESKTOP_LINK_REVOKED", statusCode: 410 });
  });
});

describe("[TC-NEW-B2-4] a link agent gets the configuration the desktop gives its embedded agent", () => {
  it("builds the same services and Git roots from the synced record", async () => {
    const r = await rig();
    await r.links.mint(session("owner"), { deviceId: DEVICE, key: KEY });
    // The desktop's embedded agent is configured from the desktop's own rows, which are what it syncs.
    const desktopSide = buildAgentConfig(FLEET_SETTING_DEFAULTS, VALUE.services as unknown as HostService[], VALUE.roots as unknown as HostGitRoot[]);
    const linkSide = buildAgentConfig(FLEET_SETTING_DEFAULTS, r.children.services as HostService[], r.children.roots as HostGitRoot[]);
    expect(linkSide.services).toEqual(desktopSide.services);
    expect(linkSide.gitRoots).toEqual(desktopSide.gitRoots);
    expect(linkSide.services).toHaveLength(1);
  });
});
