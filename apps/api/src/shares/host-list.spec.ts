import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { DESKTOP } from "../desktop/desktop.module";
import { Host } from "../hosts/host.entity";
import { pdmuxHttpPlugin } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { actor, shareWorld, who } from "./share-world";
import { SHARES, sharesHttpPlugin } from "./shares.http";

/**
 * The host list and the session picker's list with team sharing on and off, over the real access decision
 * and share rows (SQLite). A person's own are their personal scope and the active organization.
 */

let world: Awaited<ReturnType<typeof shareWorld>>;
const updated: unknown[] = [];
const SESSIONS: Record<string, AuthSession> = {
  owner: who("owner") as unknown as AuthSession,
  member: who("member") as unknown as AuthSession,
  "member-org": who("member", { activeOrganizationId: "org-1" }) as unknown as AuthSession,
  "admin-org": who("member", { activeOrganizationId: "org-1", admin: true }) as unknown as AuthSession,
  "member-org-key": who("member", { activeOrganizationId: "org-1", apiKey: true }) as unknown as AuthSession,
  "member-phone": who("member", { phone: true }) as unknown as AuthSession,
  "member-org-phone": who("member", { activeOrganizationId: "org-1", phone: true }) as unknown as AuthSession,
};
const SESSION = "00000000-0000-4000-8000-00000000a001";
let ids: { shared: string; sessionHost: string; personal: string; org: string } = { shared: "", sessionHost: "", personal: "", org: "" };

async function view(scope: unknown, id: unknown): Promise<{ id: string; label: string }> {
  const row = await world.db.getRepository(Host).findOne({ where: { id: String(id), organizationId: String(scope) } });
  if (!row) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
  return { id: row.id, label: row.label };
}

function application(desktop = false): Elysia {
  const services = new ServiceRegistry();
  services.register(PDMUX, {
    dataSource: world.db,
    database: { assertReady: (): void => undefined },
    auth: { requireSession: async (request: Request) => SESSIONS[request.headers.get("x-who") ?? ""] },
    audit: { recordRequest: async () => undefined, record: async () => undefined },
    access: world.access,
    hosts: {
      list: async (scope: string) => Promise.all((await world.db.getRepository(Host).find({ where: { organizationId: scope }, order: { label: "ASC" } })).map((row) => view(scope, row.id))),
      getView: view,
      get: view,
      update: async (scope: string, id: string) => { updated.push(scope); return view(scope, id); },
      setEnabled: async (scope: string, id: string) => { updated.push(`enabled ${scope}`); return view(scope, id); },
    },
  } as unknown as PdmuxServices);
  services.register(SHARES, world.shares);
  if (desktop) services.register(DESKTOP, { views: (_session: unknown, hosts: unknown[]) => hosts, shownFrom: async () => null, forward: () => undefined, release: () => undefined } as never);
  const context = { services } as AppContext;
  return new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(pdmuxHttpPlugin(context))
    .use(sharesHttpPlugin(context)) as unknown as Elysia;
}

async function ask(as: string, method: string, path: string, body?: unknown, desktop = false): Promise<{ status: number; json: unknown }> {
  const response = await application(desktop).handle(new Request(`http://localhost${path}`, {
    method, headers: { "x-who": as, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const text = await response.text();
  return { status: response.status, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) as unknown : text };
}

type Entry = { id: string; label: string; sharing?: unknown };
const list = async (as: string, desktop = false): Promise<Entry[]> => (await ask(as, "GET", "/hosts", undefined, desktop)).json as Entry[];
const share = (body: Record<string, unknown>) => world.shares.create(who("owner"), actor("owner"), { confirmOperate: true, ...body });

beforeEach(async () => {
  world = await shareWorld();
  updated.length = 0;
  ids = {
    shared: await world.host("personal:owner", "a-owner-box"),
    sessionHost: await world.host("personal:owner", "b-owner-sessions"),
    personal: await world.host("personal:member", "c-my-box"),
    org: await world.host("org-1", "d-org-box"),
  };
  await share({ resourceType: "host", hostId: ids.shared, teamId: "t1", level: "view" });
  await share({ resourceType: "session", hostId: ids.sessionHost, sessionKey: SESSION, teamId: "t1", level: "operate" });
  // A session share counts while the host's latest report lists the session.
  await world.db.getRepository(Host).update(ids.sessionHost, { lastHeartbeat: { sessions: [
    { name: "deploy-watch", sessionId: SESSION },
    { name: "build-log", sessionId: "00000000-0000-4000-8000-00000000a003" },
  ].map((listed) => ({ ...listed, backend: "native", attached: 0, windows: 0 })) } as unknown as Host["lastHeartbeat"] });
});
afterEach(async () => world.close());

describe("the host list with team sharing on", () => {
  it("[TC-PDTEAM-133] lists my personal hosts, the active organization's and the team-shared ones, each once, saying where it comes from", async () => {
    expect(await list("member-org")).toEqual([
      { id: ids.org, label: "d-org-box", sharing: { origin: "organization" } },
      { id: ids.personal, label: "c-my-box", sharing: { origin: "personal" } },
      { id: ids.shared, label: "a-owner-box", sharing: { origin: "team", share: { teamId: "t1", teamName: "Team t1", level: "view" } } },
    ]);
    expect(await list("member")).toEqual([
      { id: ids.personal, label: "c-my-box", sharing: { origin: "personal" } },
      { id: ids.shared, label: "a-owner-box", sharing: { origin: "team", share: { teamId: "t1", teamName: "Team t1", level: "view" } } },
    ]);
  });

  it("[TC-PDTEAM-134] with an organization active my personal host stays mine: it opens, and a change to it goes to my personal scope", async () => {
    expect((await ask("member-org", "GET", `/hosts/${ids.personal}`)).status).toBe(200);
    expect((await ask("admin-org", "PATCH", `/hosts/${ids.personal}`, { label: "renamed" })).status).toBe(200);
    expect(updated).toEqual(["personal:member"]);
    // A key keeps its one scope, and so does everybody with the switch off.
    expect((await ask("member-org-key", "GET", `/hosts/${ids.personal}`)).status).toBe(404);
    world.switchState.on = false;
    expect((await ask("member-org", "GET", `/hosts/${ids.personal}`)).status).toBe(404);
  });

  it("[TC-PDTEAM-134] a member who is no administrator changes their own personal host with an organization active; the organization's host stays the administrators'", async () => {
    const refused = { status: 403, json: { error: { code: "FLEET_ADMIN_REQUIRED" } } };
    // The operate guard (PATCH) and the manage guard (PUT enabled), each judged in the personal scope the host lives in.
    expect((await ask("member-org", "PATCH", `/hosts/${ids.personal}`, { label: "renamed" })).status).toBe(200);
    expect((await ask("member-org", "PUT", `/hosts/${ids.personal}/enabled`, { enabled: false })).status).toBe(200);
    expect(updated).toEqual(["personal:member", "enabled personal:member"]);
    // The active organization's host, somebody else's host shared to my team, a key of mine: today's refusal.
    expect(await ask("member-org", "PATCH", `/hosts/${ids.org}`, { label: "renamed" })).toEqual(refused);
    expect(await ask("member-org", "PUT", `/hosts/${ids.org}/enabled`, { enabled: false })).toEqual(refused);
    expect(await ask("member-org", "PUT", `/hosts/${ids.shared}/enabled`, { enabled: false })).toEqual(refused);
    expect(await ask("member-org-key", "PATCH", `/hosts/${ids.personal}`, { label: "renamed" })).toEqual(refused);
    // With the switch off, everything as before.
    world.switchState.on = false;
    expect(await ask("member-org", "PATCH", `/hosts/${ids.personal}`, { label: "renamed" })).toEqual(refused);
    expect(await ask("member-org", "PUT", `/hosts/${ids.personal}/enabled`, { enabled: false })).toEqual(refused);
    expect(updated).toEqual(["personal:member", "enabled personal:member"]);
  });

  it("[TC-PDTEAM-138] my own shared host is listed once as mine with its teams; a host shared through two teams once at the higher level", async () => {
    await share({ resourceType: "host", hostId: ids.shared, teamId: "t2", level: "operate" });
    const mine = await list("owner");
    expect(mine.filter((entry) => entry.id === ids.shared)).toEqual([
      { id: ids.shared, label: "a-owner-box", sharing: { origin: "personal", sharedWith: [{ teamId: "t1", teamName: "Team t1", level: "view" }, { teamId: "t2", teamName: "Team t2", level: "operate" }] } },
    ]);
    expect(mine.find((entry) => entry.id === ids.sessionHost)).toEqual({ id: ids.sessionHost, label: "b-owner-sessions", sharing: { origin: "personal" } });
    await world.setTeams("member", ["t1", "t2"]);
    expect((await list("member-org")).filter((entry) => entry.id === ids.shared)).toEqual([
      { id: ids.shared, label: "a-owner-box", sharing: { origin: "team", share: { teamId: "t2", teamName: "Team t2", level: "operate" } } },
    ]);
  });

  it("[TC-PDTEAM-139] the session picker lists a session shared on its own, only that session, and the host list does not carry its host", async () => {
    const answer = await ask("member", "GET", "/shares/sessions");
    expect(answer).toEqual({ status: 200, json: { sessions: [
      { hostId: ids.sessionHost, hostLabel: "b-owner-sessions", sessionKey: SESSION, name: "deploy-watch", origin: "team", share: { teamId: "t1", teamName: "Team t1", level: "operate" } },
    ] } });
    expect((await list("member")).map((entry) => entry.id)).not.toContain(ids.sessionHost);
    // Its owner and a stranger see no shared session; the whole host shared at its level makes it the host list's.
    expect((await ask("owner", "GET", "/shares/sessions")).json).toEqual({ sessions: [] });
    await share({ resourceType: "host", hostId: ids.sessionHost, teamId: "t1", level: "operate" });
    expect((await ask("member", "GET", "/shares/sessions")).json).toEqual({ sessions: [] });
  });

  it("[TC-PDTEAM-180] a session shared above its whole host's level is still listed, with that level; at the host's level it is not", async () => {
    await share({ resourceType: "host", hostId: ids.sessionHost, teamId: "t1", level: "view" });
    expect((await list("member")).find((entry) => entry.id === ids.sessionHost)?.sharing).toEqual({ origin: "team", share: { teamId: "t1", teamName: "Team t1", level: "view" } });
    expect((await ask("member", "GET", "/shares/sessions")).json).toEqual({ sessions: [
      { hostId: ids.sessionHost, hostLabel: "b-owner-sessions", sessionKey: SESSION, name: "deploy-watch", origin: "team", share: { teamId: "t1", teamName: "Team t1", level: "operate" } },
    ] });
    // A session at view on a host at view adds nothing the host list does not already give.
    const other = "00000000-0000-4000-8000-00000000a003";
    await share({ resourceType: "session", hostId: ids.sessionHost, sessionKey: other, teamId: "t1", level: "view" });
    expect(((await ask("member", "GET", "/shares/sessions")).json as { sessions: { sessionKey: string }[] }).sessions.map((row) => row.sessionKey)).toEqual([SESSION]);
  });

  it("[TC-PDTEAM-139] a shared session carries its name while its host lists it, and only that session's name", async () => {
    const other = "00000000-0000-4000-8000-00000000a002";
    const beat = (sessions: { name: string; sessionId: string }[]) =>
      world.db.getRepository(Host).update(ids.sessionHost, { lastHeartbeat: { sessions: sessions.map((listed) => ({ ...listed, backend: "native", attached: 0, windows: 0 })) } as unknown as Host["lastHeartbeat"] });
    const listed = async () => ((await ask("member", "GET", "/shares/sessions")).json as { sessions: { sessionKey: string; name?: string }[] }).sessions;
    await beat([{ name: "deploy-watch", sessionId: SESSION }, { name: "private-notes", sessionId: other }]);
    expect((await listed()).map(({ sessionKey, name }) => ({ sessionKey, name }))).toEqual([{ sessionKey: SESSION, name: "deploy-watch" }]);
    // The session ended (the host's report drops it), or the host has no report: its share lists nothing.
    await beat([{ name: "private-notes", sessionId: other }]);
    expect(await listed()).toEqual([]);
    await beat([{ name: "deploy-watch", sessionId: SESSION }]);
    expect((await listed()).map(({ sessionKey }) => sessionKey)).toEqual([SESSION]);
    await world.db.getRepository(Host).update(ids.sessionHost, { lastHeartbeat: null });
    expect(await listed()).toEqual([]);
  });
});

describe("the phone app with team sharing on", () => {
  it("[TC-PDTEAM-073] lists no shared host and opens none: the same 404 as a host that does not exist, and no origin", async () => {
    // The person on the web sees the share; the same person on the phone does not.
    expect((await list("member")).map((entry) => entry.id)).toContain(ids.shared);
    expect(await list("member-phone")).toEqual([{ id: ids.personal, label: "c-my-box" }]);
    for (const path of [`/hosts/${ids.shared}`, `/hosts/${ids.sessionHost}`, "/hosts/00000000-0000-4000-8000-0000000000ff"]) {
      expect(await ask("member-phone", "GET", path)).toEqual({ status: 404, json: { error: { code: "HOST_NOT_FOUND" } } });
    }
    // The session picker and the share routes are not there for the phone, as for a key.
    expect((await ask("member-phone", "GET", "/shares/sessions")).status).toBe(404);
    // Its own host opens as before.
    expect((await ask("member-phone", "GET", `/hosts/${ids.personal}`)).status).toBe(200);
  });

  it("[TC-PDTEAM-074] switching organization on the phone brings no shared host and keeps the one scope it acts in", async () => {
    expect(await list("member-org-phone")).toEqual([{ id: ids.org, label: "d-org-box" }]);
    expect((await ask("member-org-phone", "GET", `/hosts/${ids.shared}`)).status).toBe(404);
    expect((await ask("member-org-phone", "GET", `/hosts/${ids.personal}`)).status).toBe(404);
    expect((await ask("member-org-phone", "GET", `/hosts/${ids.org}`)).status).toBe(200);
  });
});

describe("the host list with team sharing off", () => {
  it("[TC-PDTEAM-144] is the one scope the session acts in, with no new field, and the session picker's list is the switch's 404", async () => {
    world.switchState.on = false;
    expect(await list("member-org")).toEqual([{ id: ids.org, label: "d-org-box" }]);
    expect(await list("member")).toEqual([{ id: ids.personal, label: "c-my-box" }]);
    expect((await ask("member", "GET", "/shares/sessions")).status).toBe(404);
  });

  it("[TC-PDTEAM-144] a key keeps the one scope with the switch on", async () => {
    expect(await list("member-org-key")).toEqual([{ id: ids.org, label: "d-org-box" }]);
  });

  it("[TC-PDTEAM-133] the list is the same with the desktop module registered, as it is on every server", async () => {
    expect(await list("member-org", true)).toEqual(await list("member-org"));
    expect(await list("member", true)).toEqual(await list("member"));
    expect((await list("member", true)).map((entry) => entry.id)).toContain(ids.shared);
  });
});
