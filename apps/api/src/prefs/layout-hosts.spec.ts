import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test";
import { Elysia } from "elysia";
import type { DataSource } from "typeorm";
import type { AuthSession } from "../auth/auth.service";
import { ServiceRegistry, type AppContext } from "../core/services";
import { createAppDataSource, createDataSourceOptions } from "../database/app-data-source";
import { DesktopRecord } from "../desktop/desktop-record.entity";
import { Host } from "../hosts/host.entity";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { LayoutHosts } from "./layout-hosts";

/** "ann" is in org-a and org-b. org-x and bob's personal space are somebody else's. */
const IN = new Set(["org-a", "org-b"]);
const isMember = mock(async (_userId: string, organizationId: string) => IN.has(organizationId));
const pane = (hostId: string) => ({ id: `p-${hostId}`, hostId, kind: "attach", session: "main" });
const layout = (ids: readonly string[]) => ({ mode: "split4", slots: [...ids.map(pane), null] });

let source: DataSource;
const id: Record<string, string> = {};
let service: LayoutHosts;
beforeAll(async () => {
  source = createAppDataSource(createDataSourceOptions({ DATABASE_PROVIDER: "sqlite", DATABASE_URL: "sqlite://:memory:" }));
  await source.initialize();
  const hosts = source.getRepository(Host);
  for (const [label, organizationId] of [["box-a", "org-a"], ["box-b", "org-b"], ["laptop", "personal:ann"], ["secret", "org-x"], ["bobs", "personal:bob"]] as const) {
    id[label] = (await hosts.save(hosts.create({ label, organizationId }))).id;
  }
  id.deleted = crypto.randomUUID();
  service = new LayoutHosts(hosts, source.getRepository(DesktopRecord), isMember);
});
afterAll(async () => { await source.destroy(); });
const names = (found: { hosts: Array<{ name: string | null }> }): Array<string | null> => found.hosts.map((host) => host.name).sort();

describe("[TC-PDDESKTOP-089] the server names only hosts of scopes the person is in now", () => {
  it("in the other organization and the personal space, and not those of the scope it lists itself", async () => {
    const all = [layout(Object.values(id))];
    expect(names(await service.elsewhere("ann", "org-a", all))).toEqual(["box-b", "laptop"]);
    expect(names(await service.elsewhere("ann", "personal:ann", all))).toEqual(["box-a", "box-b"]);
    expect(await service.elsewhere("ann", "org-a", [layout([id["box-b"]!])])).toEqual({ hosts: [{ id: id["box-b"]!, name: "box-b" }] });
  });

  it("answers for somebody else's host exactly as for one that does not exist", async () => {
    const answers = await Promise.all(["secret", "bobs", "deleted"].map((name) => service.elsewhere("ann", "org-a", [layout([id[name]!])])));
    for (const answer of answers) expect(answer).toEqual({ hosts: [] });
  });

  it("names no host of an organization the person left", async () => {
    IN.delete("org-b");
    try { expect(names(await service.elsewhere("ann", "org-a", [layout(Object.values(id))]))).toEqual(["laptop"]); } finally { IN.add("org-b"); }
  });

  it("asks the database for ids only, whatever a layout holds: PostgreSQL refuses anything else in that column", async () => {
    const find = spyOn(source.getRepository(Host), "find");
    await service.elsewhere("ann", "org-a", [layout(["host:server:x", id["box-b"]!])]);
    expect(JSON.stringify(find.mock.calls)).not.toContain("host:server:x");
    find.mockRestore();
    expect(await service.elsewhere("ann", "org-a", [layout(["host:server:x", "'"]), {}, { slots: "x" }])).toEqual({ hosts: [] });
  });

  it("[TC-PDDESKTOP-103] says that it does not know where a computer is that is shared nowhere, and asks nobody", async () => {
    const key = `host:${crypto.randomUUID()}:${crypto.randomUUID()}`;
    const find = spyOn(source.getRepository(Host), "find");
    expect(await service.elsewhere("ann", "org-a", [layout([key])])).toEqual({ hosts: [], unsure: [key] });
    expect(find).not.toHaveBeenCalled();
    find.mockRestore();
    expect(await service.elsewhere("ann", "org-a", [layout([key, id["box-b"]!, id.secret!])])).toEqual({ hosts: [{ id: id["box-b"]!, name: "box-b" }], unsure: [key] });
    isMember.mockRejectedValueOnce(new Error("database away"));
    expect(await service.elsewhere("ann", "org-a", [layout([id["box-b"]!, key])])).toEqual({ hosts: [], unsure: [id["box-b"]!, key] });
  });

  it("says that it does not know when the membership or the hosts cannot be read", async () => {
    isMember.mockRejectedValueOnce(new Error("database away"));
    expect(await service.elsewhere("ann", "org-a", [layout([id["box-b"]!])])).toEqual({ hosts: [], unsure: [id["box-b"]!] });
  });
});

describe("[TC-PDDESKTOP-088] the web page learns which hosts of its layouts are elsewhere", () => {
  const application = (more: Partial<AuthSession> = {}) => {
    const session = { user: { id: "ann", role: "user" }, session: { activeOrganizationId: "org-a" }, ...more } as unknown as AuthSession;
    const services = new ServiceRegistry();
    services.register(PDMUX, {
      auth: { requireSession: async () => session }, database: { assertReady: () => undefined },
      prefs: { read: async () => ({ layouts: [{ name: "default", payload: layout([id["box-a"]!, id["box-b"]!, id.secret!]) }], hostPrefs: {} }) },
      hosts: { list: async () => [] }, layoutHosts: service,
    } as unknown as PdmuxServices);
    const app = new Elysia().onError(({ error }) => Response.json({ error: String(error) }, { status: 500 })).use(pdmuxHttpPlugin({ services } as AppContext)) as unknown as { handle(request: Request): Promise<Response> };
    return (path: string): Promise<Response> => app.handle(new Request(`http://localhost${path}`));
  };

  it("and both reads name the scope they were made in", async () => {
    const get = application();
    expect(((await (await get("/prefs")).json()) as Record<string, unknown>).elsewhere).toEqual({ connection: "org-a", hosts: [{ id: id["box-b"]!, name: "box-b" }] });
    const list = await get("/hosts");
    expect([list.status, list.headers.get("x-pdmux-connection"), list.headers.get("x-pdmux-layout-set")]).toEqual([200, "org-a", null]);
  });

  it("but an API key, which acts in one scope, does not", async () => {
    const get = application({ apiKey: { keyId: "k", tier: "read" } } as unknown as Partial<AuthSession>);
    const prefs = await (await get("/prefs")).json() as Record<string, unknown>;
    expect(prefs.layouts).toHaveLength(1);
    expect(prefs).not.toHaveProperty("elsewhere");
  });
});
