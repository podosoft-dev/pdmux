import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { WORKFLOW_SCHEMA } from "@pdmux/core";
import { LIVE_ADMIN, startLiveApi, type Answer, type LiveApi, type Who } from "../testing/live-api";
import { KEPT_FOR_WRITE_KEYS, MEMBERS_MAY } from "./key-tier.routes";

/**
 * What a server administrator's API key may do, asked of the running API: a key acts with its own
 * tier, not with everything its person may do.
 */

const NOWHERE = "00000000-0000-4000-8000-000000000000";
const KEY_REFUSED = "API_KEY_FORBIDDEN(admin-tier)";
/** Not asked: the API's own documents and health, the sign-in library's routes (`auth/key-boundary.spec.ts`) and the sockets. */
const NOT_ASKED = /^\/(?:$|\*$|api\/auth(?:\/|$)|api-docs|health)/;

let api: LiveApi;
let org = "";
let team = "";
let member: Who;
let memberId = "";
let person: Who;
const keys = {} as Record<"read" | "write" | "admin", Who>;
/** A write key and an admin key made outside any organization, and the person's own host there. */
const own = {} as Record<"write" | "admin", Who>;

const said = (answer: Answer): string => `${answer.status}${answer.code ? ` ${answer.code}` : ""}`;
const label = (): string => `h-${crypto.randomUUID().slice(0, 8)}`;

async function makeKey(tier: "read" | "write" | "admin"): Promise<Who> {
  const made = await api.ask(person, "POST", "/account/api-keys", { name: `${tier} key`, tier, scopes: [] });
  if (made.status !== 201) throw new Error(`key ${tier}: ${said(made)}`);
  return { "x-api-key": String(made.body.key) };
}
async function makeHost(who: Who = person): Promise<string> {
  const made = await api.ask(who, "POST", "/hosts", { label: label() });
  if (made.status !== 201) throw new Error(`host: ${said(made)}`);
  return String(made.body.id);
}
async function openOrganization(who: Who): Promise<void> {
  const opened = await api.ask(who, "POST", "/api/auth/organization/set-active", { organizationId: org });
  if (opened.status !== 200) throw new Error(`organization: ${said(opened)}`);
}

beforeAll(async () => {
  api = await startLiveApi();
  person = (await api.signIn(LIVE_ADMIN)).who;
  own.write = await makeKey("write");
  own.admin = await makeKey("admin");
  await api.ask(person, "PUT", "/account/settings", { automationEnabled: true, workflowsEnabled: true, teams: true });
  org = String((await api.ask(person, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).body.id);
  await openOrganization(person);
  for (const tier of ["read", "write", "admin"] as const) keys[tier] = await makeKey(tier);
  const added = await api.signIn("member@example.com");
  member = added.who;
  memberId = added.id;
  const joined = await api.ask(person, "POST", "/account/org-member", { organizationId: org, userId: added.id, role: "member" });
  if (joined.status !== 201) throw new Error(`member: ${said(joined)}`);
  await openOrganization(member);
  team = String((await api.ask(person, "POST", "/api/auth/organization/create-team", { name: "Alpha team", organizationId: org })).body.id);
}, 30_000);
afterAll(async () => { await api?.stop(); });

const at = { x: 0, y: 0 };
const flow = (settings: Record<string, unknown>, mode: string, trigger = "trigger.manual"): unknown => ({
  schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [],
  nodes: [
    { id: "start", type: trigger, config: {}, position: at },
    { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" }, position: at },
    { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: mode }, position: at },
  ],
  edges: [{ id: "e0", from: "start", to: "pick", when: "success" }, { id: "e1", from: "pick", to: "launch", when: "success" }],
  ...settings,
});

/** What reaches the judgement on a route that looks at the request first; elsewhere an empty body does. */
function bodyFor(name: string): unknown {
  const person = { organizationId: org, teamId: team, userId: memberId };
  const icon = new FormData();
  icon.set("file", new File(["<svg xmlns='http://www.w3.org/2000/svg'/>"], "icon.svg", { type: "image/svg+xml" }));
  return ({
    "POST /account/org-member": { organizationId: org, userId: memberId, role: "member" },
    "POST /account/team-member": person,
    "PUT /account/team-manager": { teamId: team, userId: memberId, manager: true },
    "POST /admin/notifier/rules": { event: "*", targetId: NOWHERE },
    "POST /admin/notifier/targets": { name: "hook", channel: "webhook", settings: { url: "https://hooks.example.com/hook" } },
    "POST /events": { message: "hello" },
    "POST /site/favicon": icon,
  } as Record<string, unknown>)[name] ?? {};
}
function queryFor(name: string): string {
  if (name === "GET /account/team-candidates") return `?teamId=${team}`;
  return name === "DELETE /account/team-member" ? `?teamId=${team}&userId=${NOWHERE}` : "";
}

describe("an API key of the write tier does not administer", () => {
  it("[TC-PDAUTO-212] it cannot delete a host or change the fleet's settings, HTTP connections or VM providers; an admin key and the person can", async () => {
    const changes: Array<[string, () => Promise<[string, string, unknown?]>, number]> = [
      ["delete a host", async () => ["DELETE", `/hosts/${await makeHost()}`], 200],
      ["switch a host off", async () => ["PUT", `/hosts/${await makeHost()}/enabled`, { enabled: false }], 200],
      ["change the fleet's settings", async () => ["PUT", "/fleet/settings", { mcpUserTokens: true }], 200],
      ["make an HTTP connection", async () => ["POST", "/http-connections", { name: label(), baseUrl: "https://example.com", methods: ["GET"], headers: [] }], 201],
      ["make a host's MCP key", async () => ["POST", `/hosts/${await makeHost()}/mcp-keys`, { label: label(), expiresInDays: 30, scopes: ["read"] }], 201],
      ["force a machine off", async () => ["POST", `/hosts/${await makeHost()}/vm/power`, { action: "stop" }], 404],
      ["delete a VM provider", async () => ["DELETE", `/vm/providers/${NOWHERE}`], 404],
    ];
    for (const [what, request, allowed] of changes) {
      expect([what, said(await api.ask(keys.write, ...(await request())))]).toEqual([what, `403 ${KEY_REFUSED}`]);
      for (const who of [keys.admin, person]) expect([what, (await api.ask(who, ...(await request()))).status]).toEqual([what, allowed]);
      expect([what, said(await api.ask(member, ...(await request())))]).toEqual([what, "403 FLEET_ADMIN_REQUIRED"]);
    }
  });

  it("[TC-PDAUTO-213] it cannot start a CLI that asks before nothing; an admin key can, and it starts one that asks", async () => {
    const host = await makeHost();
    const start = async (who: Who, permissionMode: string): Promise<string> => said(await api.ask(who, "POST", `/terminal/${host}/sessions/start`,
      { backend: "tmux", tmuxId: "$1", session: "work", program: "claude", permissionMode, waitMs: 0 }));
    for (const mode of ["bypass", "planBypass"]) {
      expect([mode, await start(keys.write, mode)]).toEqual([mode, `403 ${KEY_REFUSED}`]);
      expect([mode, await start(keys.admin, mode)]).not.toEqual([mode, `403 ${KEY_REFUSED}`]);
      // The judgement is behind it: the next answer is about the host, as it is for the person.
      expect([mode, await start(keys.admin, mode)]).toEqual([mode, await start(person, mode)]);
    }
    expect(await start(keys.write, "default")).toBe(await start(person, "default"));
  });

  it("[TC-PDAUTO-214] it cannot save or import a workflow that starts such a CLI, or one a webhook starts without approval", async () => {
    const bypass = flow({ allowBypass: true }, "bypass");
    const plain = flow({}, "default");
    const saved = String((await api.ask(keys.write, "POST", "/workflows", { definition: plain })).body.id);
    expect(saved).toMatch(/^[0-9a-f-]{36}$/);
    const refused = "403 FLEET_ADMIN_REQUIRED";
    for (const definition of [bypass, flow({ requireStartApproval: false }, "default", "trigger.webhook")]) {
      expect(said(await api.ask(keys.write, "POST", "/workflows", { definition }))).toBe(refused);
      expect(said(await api.ask(keys.write, "POST", "/workflows/import", definition))).toBe(refused);
      expect(said(await api.ask(keys.write, "PUT", `/workflows/${saved}`, { definition }))).toBe(refused);
      for (const who of [keys.admin, person]) expect((await api.ask(who, "POST", "/workflows", { definition })).status).toBe(201);
    }
    expect((await api.ask(keys.write, "PUT", `/workflows/${saved}`, { definition: plain })).status).toBe(200);
  });

  it("[TC-PDAUTO-215] it still makes, edits and connects a host, and updates its agent", async () => {
    for (const who of [keys.write, own.write]) {
      const host = await makeHost(who);
      expect((await api.ask(who, "PATCH", `/hosts/${host}`, { label: label() })).status).toBe(200);
      expect((await api.ask(who, "POST", `/hosts/${host}/enrollments`, {})).status).toBe(201);
      expect((await api.ask(who, "POST", `/hosts/${host}/tokens`, { name: label() })).status).toBe(201);
      // The host has no agent, which is what everybody is told.
      const update = said(await api.ask(who, "POST", `/hosts/${host}/agent/update`, {}));
      expect(update).not.toContain("403");
      expect(update).toBe(said(await api.ask(who === own.write ? own.admin : person, "POST", `/hosts/${host}/agent/update`, {})));
    }
    // A key that only reads does none of it.
    expect(said(await api.ask(keys.read, "POST", "/hosts", { label: label() }))).toBe("403 API_KEY_FORBIDDEN(read-only)");
  });

  it("[TC-PDAUTO-216] one made outside an organization cannot delete its person's own host; their admin key can", async () => {
    const host = await makeHost(own.write);
    expect(said(await api.ask(own.write, "DELETE", `/hosts/${host}`))).toBe(`403 ${KEY_REFUSED}`);
    expect((await api.ask(own.write, "GET", `/hosts/${host}`)).status).toBe(200);
    expect((await api.ask(own.admin, "DELETE", `/hosts/${host}`)).status).toBe(200);
  });

  it("[TC-PDAUTO-217] on every route: where a member is refused, so is the write key, and a route a member may use is one somebody decided on", async () => {
    const asked = api.routes.filter(({ method, path }) => !NOT_ASKED.test(path) && method !== "WS" && method !== "OPTIONS");
    expect(asked.length).toBeGreaterThan(200);
    const host = await makeHost();
    const open = new Set<string>();
    const kept = new Set<string>();
    const wrong: string[] = [];
    for (const route of asked) {
      const method = route.method === "ALL" ? "POST" : route.method;
      const name = `${method} ${route.path}`;
      const path = route.path.replace(":hostId", host).replace(/:[A-Za-z]+\??/g, NOWHERE).replace(/\*$/, "x") + queryFor(name);
      const body = method === "GET" ? undefined : bodyFor(name);
      let asMember = await api.ask(member, method, path, body);
      if (asMember.status === 401) {
        // A route before this one ended the member's login.
        member = (await api.signIn("member@example.com")).who;
        await openOrganization(member);
        asMember = await api.ask(member, method, path, body);
      }
      if (asMember.status !== 403) { open.add(name); continue; }
      const asKey = await api.ask(keys.write, method, path, body);
      if (asKey.status === 403) continue;
      if (KEPT_FOR_WRITE_KEYS.has(name)) kept.add(name);
      else wrong.push(`${name}: a member gets ${said(asMember)}, a write key ${said(asKey)}`);
    }
    expect(wrong).toEqual([]);
    // ⚠ A NEW ROUTE FAILS HERE UNTIL SOMEBODY DECIDES. A member was not refused, which means either
    // that members may use it, or that another check answered first (a missing field, an unknown id)
    // and the judgement was never reached. `key-tier.routes.ts` says how to decide.
    expect([...open].filter((name) => !MEMBERS_MAY.has(name)).sort()).toEqual([]);
    // …and the lists hold nothing the server no longer has, or now refuses.
    expect([...MEMBERS_MAY].filter((name) => !open.has(name)).sort()).toEqual([]);
    expect([...KEPT_FOR_WRITE_KEYS].filter((name) => !kept.has(name)).sort()).toEqual([]);
  }, 30_000);
});

describe("what no API key does, whatever its tier", () => {
  it("[TC-PDAUTO-228][TC-PDAUTO-229] it neither links or unlinks a Telegram account nor presses a notification's button", async () => {
    const refused = "403 API_KEY_FORBIDDEN(surface)";
    const asks: Array<[string, string, number]> = [
      ["POST", "/notify/telegram/link", 201],
      ["DELETE", "/notify/telegram/link", 204],
      // No such notification: the person is asked about it, a key is not.
      ["POST", `/notify/actions/${NOWHERE}`, 404],
    ];
    for (const [method, path, asPerson] of asks) {
      for (const at of [path, `${path}/`]) {
        for (const key of [keys.write, keys.admin, own.write, own.admin]) expect([method, at, said(await api.ask(key, method, at, {}))]).toEqual([method, at, refused]);
        expect((await api.ask(keys.read, method, at, {})).status).toBe(403);
      }
      expect([method, path, (await api.ask(person, method, path, {})).status]).toEqual([method, path, asPerson]);
    }
  });

  it("[TC-PDFLOW-864][TC-PDFLOW-929][TC-PDAUTO-154] it does not start a run past its lock group, let one type after a person did, or run one step by itself", async () => {
    const choices = [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }];
    const judged = {
      schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [],
      nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "judge", type: "agent.judge", config: { hostId: await makeHost(), prompt: "Ready?", choices }, position: at }],
      edges: [{ id: "e0", from: "start", to: "judge", when: "success" }],
    };
    const made = await api.ask(person, "POST", "/workflows", { definition: judged });
    if (made.status !== 201) throw new Error(`workflow: ${said(made)}`);
    const id = String(made.body.id);
    const asks: Array<[string, unknown, string, string]> = [
      [`/workflows/runs/${NOWHERE}/start-now`, { revision: 0 }, "403 APPROVAL_NEEDS_PERSON", "404 RUN_NOT_FOUND"],
      [`/workflows/runs/${NOWHERE}/leases/${NOWHERE}/acknowledge`, { seen: new Date().toISOString() }, "403 APPROVAL_NEEDS_PERSON", "404 RUN_NOT_FOUND"],
      [`/workflows/${id}/node-runs`, { nodeId: "judge" }, "403 NODE_RUN_NEEDS_PERSON", "202"],
    ];
    for (const [path, body, refused, asPerson] of asks) {
      for (const key of [keys.write, keys.admin]) expect([path, said(await api.ask(key, "POST", path, body))]).toEqual([path, refused]);
      expect((await api.ask(keys.read, "POST", path, body)).status).toBe(403);
      expect([path, said(await api.ask(person, "POST", path, body))]).toEqual([path, asPerson]);
    }
  });
});
