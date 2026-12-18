import { ownScopeAccess } from "../testing/own-scope-access";
import "reflect-metadata";
import { describe, expect, it } from "bun:test";
import { Elysia } from "elysia";

import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { DesktopRouter } from "../desktop/desktop-router";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
import { ApiHostGateway } from "../mcp/host-gateway";
import type { McpTier } from "../mcp/mcp-tier";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { hostPathsFor, hostViewForBrowser } from "./host-view";

/** Where the agent's file is on the host, and the command made of it: for a person, and for a key from the `operate` tier up. */
const ID = "11111111-1111-4111-8111-111111111111";
const BIN = "/opt/pdmux/bin/pdmux-agent";
const programs = [{ id: "claude", state: "absent", found: 0, expected: 10, reason: "edited", version: "2.1.346" }];
const row = { id: ID, label: "build-01", enabled: true, online: true, tags: [], capabilities: [], lastSeenAt: null, agentVersion: "0.1.51", aiPrograms: { checkedAt: 1, programs: [{ id: "claude", version: "2.1.346" }] }, sessions: [], hookState: { checkedAt: 1, bin: BIN, user: "build-user", programs } };
const hosts = { list: async () => [row], getView: async () => row, get: async () => row };

const person = (role: "admin" | "user"): AuthSession => ({ user: { id: "u", role, name: "U", email: "u@example.com" }, session: { activeOrganizationId: "org-1" } }) as unknown as AuthSession;
const key = (tier: "read" | "write", role: "admin" | "user" = "admin"): AuthSession => ({ ...person(role), apiKey: { keyId: "k", name: "laptop", userId: "u", tier, scopes: [], organizationId: "org-1" } }) as unknown as AuthSession;

async function hostsFor(as: AuthSession): Promise<Array<{ hookState: Record<string, unknown> }>> {
  const services = new ServiceRegistry();
  services.register(PDMUX, { database: { assertReady: () => undefined }, auth: { requireSession: async () => as, session: async () => as }, audit: { recordRequest: async () => undefined }, access: ownScopeAccess(), hosts } as unknown as PdmuxServices);
  const app = new Elysia().use(pdmuxHttpPlugin({ services } as AppContext));
  const [list, one] = await Promise.all(["/hosts", `/hosts/${ID}`].map(async (path) => (await app.handle(new Request(`http://localhost${path}`))).json()));
  return [...(list as Array<{ hookState: Record<string, unknown> }>), one as { hookState: Record<string, unknown> }];
}

describe("[TC-PDAUTO-250] the hook state a read-tier key gets says nothing of where the agent's file is", () => {
  it("[TC-PDAUTO-250] the host list and the single host leave the path out for a read-tier key, and keep the state and the counts", async () => {
    for (const as of [key("read"), key("read", "user"), key("write", "user")]) {
      const views = await hostsFor(as);
      expect(views).toHaveLength(2);
      for (const view of views) {
        expect(view.hookState).toEqual({ checkedAt: 1, programs });
        expect(JSON.stringify(view)).not.toContain(BIN);
      }
    }
    // The service's own row, which the engine reads, is not changed.
    expect(row.hookState.bin).toBe(BIN);
  });

  it("[TC-PDAUTO-250] a person signed in, whatever their role, and a key at `operate` see it as before", async () => {
    for (const as of [person("admin"), person("user"), key("write")]) {
      for (const view of await hostsFor(as)) expect(view.hookState).toMatchObject({ bin: BIN, user: "build-user" });
    }
  });

  it("[TC-PDAUTO-250] over MCP a read-tier key gets no command, and is still told that somebody has something to do", async () => {
    const fleet = (tier: McpTier) => new ApiFleetGateway({ keyId: "k", userId: "u", organizationId: "org-1", tier, effectiveTier: tier, keyName: "k", canApprove: false, credential: "mcp-token" }, { hosts, origin: "https://pdmux.example.test" } as never);
    const { hooks } = await fleet("read").detail(ID);
    expect(hooks).toMatchObject({ reported: true, behind: ["claude"], fixCommand: null, programs: [{ program: "claude", reason: "edited", needsPerson: true }] });
    expect(JSON.stringify(await fleet("read").detail(ID))).not.toContain(BIN);
    for (const tier of ["operate", "admin"] as const) expect((await fleet(tier).detail(ID)).hooks?.fixCommand).toBe(`${BIN} hooks install`);
    const host = new ApiHostGateway({ keyId: "k", hostId: ID, organizationId: "org-1", scopes: [] }, { hosts, audit: () => {} } as never);
    expect((await host.detail()).hooks?.fixCommand).toBe(`${BIN} hooks install`);
  });

  it("[TC-PDAUTO-250] the desktop's own answer for a list is trimmed the same way, a view without sessions too", async () => {
    const router = new DesktopRouter({ bindings: async () => [], hasForeignBinding: async () => false, origin: "here" } as never, null);
    const views = (as: AuthSession) => router.views(as, [row] as never) as Promise<Array<{ hookState: Record<string, unknown> }>>;
    expect((await views(key("read")))[0]?.hookState).toEqual({ checkedAt: 1, programs });
    expect((await views(person("user")))[0]?.hookState.bin).toBe(BIN);
    expect(hostViewForBrowser({ hookState: row.hookState }, hostPathsFor(key("read")))).toEqual({ hookState: { checkedAt: 1, programs } } as never);
  });
});
