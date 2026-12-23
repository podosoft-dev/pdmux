import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/**
 * Every way to put a tag on a host, and to get a code or a token for one, asked of the running API by a key of each
 * tier, by a coding CLI and by the signed-in administrator. `vm-credentials.spec.ts` has the two that need a provider.
 */

let api: LiveApi;
let admin: Who;
let member: Who;
let writeKey: Who;
let adminKey: Who;
let org: string;
let vaulted: string;
let direct: string;
let plain: string;
let made = 0;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}
async function codeOf(who: Who, method: string, path: string, body?: unknown): Promise<string> {
  const answer = await api.ask(who, method, path, body);
  return answer.status < 300 ? "ok" : String(answer.code);
}
/** Calls an MCP tool with a key; the text it answers. */
async function tool(who: Who, name: string, args: Record<string, unknown>): Promise<{ failed: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${api.port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${String((who as Record<string, string>)["x-api-key"])}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  const { result } = JSON.parse(data ? data.slice("data: ".length) : body) as { result?: { isError?: boolean; content: { text: string }[] } };
  if (!result) throw new Error(`MCP answered ${response.status} ${body.slice(0, 300)}`);
  return { failed: result.isError === true, text: result.content.map(({ text }) => text).join("\n") };
}
const label = (): string => `box-${(made += 1)}`;
const addHost = async (tags: string[]): Promise<string> => String((await ok(admin, "POST", "/hosts", { label: label(), tags })).id);
const tagsOf = async (id: string): Promise<unknown> => (await ok(admin, "GET", `/hosts/${id}`)).tags;
const latest = async (action: string): Promise<unknown> =>
  (await ok(admin, "GET", "/audit-logs?limit=100") as unknown as { action: string; metadata?: unknown }[]).find((row) => row.action === action)?.metadata;

/** What a desktop app sends to change a host of this server. */
async function syncTags(who: Who, id: string, tags: string[]): Promise<string> {
  const deviceId = "99999999-9999-4999-8999-999999999999";
  const { records } = await ok(admin, "POST", "/desktop/sync", { version: 1, deviceId, name: "Laptop", changes: [] }) as { records: { key: string; kind: string; origin: string; hash: string; value: Record<string, unknown> }[] };
  const record = records.find(({ key }) => key.endsWith(id));
  if (!record) throw new Error("The host is not in the sync");
  const { hash, ...rest } = record;
  return codeOf(who, "POST", "/desktop/sync", { version: 1, deviceId, name: "Laptop", changes: [{ ...rest, value: { ...record.value, tags }, base: hash }] });
}

beforeAll(async () => {
  api = await startLiveApi();
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok(admin, "PUT", "/account/settings", { teams: true });
  org = String((await ok(admin, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: org });
  const added = await api.signIn("member@example.com");
  member = added.who;
  await ok(admin, "POST", "/account/org-member", { organizationId: org, userId: added.id, role: "member" });
  await ok(member, "POST", "/api/auth/organization/set-active", { organizationId: org });
  await ok(admin, "PUT", "/fleet/settings", { mcpUserTokens: true });
  const key = async (tier: string): Promise<Who> => ({ "x-api-key": String((await ok(admin, "POST", "/account/api-keys", { name: tier, tier, scopes: [] })).key) });
  [writeKey, adminKey] = [await key("write"), await key("admin")];
  plain = await addHost(["other"]);
  direct = await addHost([]);
  const store = (name: string, targets: unknown[]) => ok(admin, "POST", "/host-credentials", { name, kind: "env", target: name.toUpperCase(), value: "a-value-to-keep", targets });
  await store("gh", [{ tag: "vault" }]);
  await store("own", [{ hostId: direct }]);
  vaulted = await addHost(["vault"]);
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("a tag that carries a credential", () => {
  it("[TC-PDHOST-094] is refused to a key of every tier and to MCP on every way in, and nothing is written", async () => {
    const before = (await ok(admin, "GET", "/hosts") as unknown as unknown[]).length;
    for (const who of [writeKey, adminKey]) {
      expect(await codeOf(who, "POST", "/hosts", { label: "sneaked", tags: ["vault"] })).toBe("TAG_GRANTS_CREDENTIALS");
      expect(await codeOf(who, "PATCH", `/hosts/${plain}`, { tags: ["other", "vault"] })).toBe("TAG_GRANTS_CREDENTIALS");
      const create = await tool(who, "host_create", { label: "sneaked", tags: ["vault"] });
      const update = await tool(who, "host_update", { hostId: plain, tags: ["vault"] });
      for (const answer of [create, update]) expect([answer.failed, answer.text.includes("TAG_GRANTS_CREDENTIALS")]).toEqual([true, true]);
    }
    expect(await syncTags(adminKey, plain, ["vault"])).toBe("TAG_GRANTS_CREDENTIALS");
    expect(await codeOf(member, "POST", "/hosts", { label: "sneaked", tags: ["vault"] })).toBe("FLEET_ADMIN_REQUIRED");
    expect(await codeOf(member, "PATCH", `/hosts/${plain}`, { tags: ["vault"] })).toBe("FLEET_ADMIN_REQUIRED");
    expect(await tagsOf(plain)).toEqual(["other"]);
    expect((await ok(admin, "GET", "/hosts") as unknown as unknown[]).length).toBe(before);
    // The administrator, signed in, may on each of them.
    const mine = await addHost(["vault"]);
    expect(await codeOf(admin, "PATCH", `/hosts/${mine}`, { tags: [] })).toBe("ok");
    expect(await codeOf(admin, "PATCH", `/hosts/${mine}`, { tags: ["vault"] })).toBe("ok");
    await ok(admin, "PATCH", `/hosts/${mine}`, { tags: [] });
    expect(await syncTags(admin, mine, ["vault"])).toBe("ok");
    expect(await tagsOf(mine)).toEqual(["vault"]);
  });

  it("[TC-PDHOST-094] a host does not move out with credentials, or into a scope where its tag carries one", async () => {
    const person = await api.signIn("person@example.com");
    const to = { targetEmail: "person@example.com" };
    expect(await codeOf(admin, "POST", `/hosts/${vaulted}/move`, to)).toBe("HOST_HOLDS_CREDENTIALS");
    expect(await codeOf(admin, "POST", `/hosts/${direct}/move`, to)).toBe("HOST_HOLDS_CREDENTIALS");
    await ok(person.who, "POST", "/host-credentials", { name: "mine", kind: "env", target: "MINE", value: "their-own-value", targets: [{ tag: "laptop" }] });
    const laptop = await addHost(["laptop"]);
    expect(await codeOf(admin, "POST", `/hosts/${laptop}/move`, to)).toBe("TAG_GRANTS_CREDENTIALS");
    await ok(admin, "PATCH", `/hosts/${laptop}`, { tags: ["free"] });
    expect(await codeOf(admin, "POST", `/hosts/${laptop}/move`, to)).toBe("ok");
    // Into the mover's own scope it is theirs to give.
    await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: null });
    await ok(admin, "POST", "/host-credentials", { name: "home", kind: "env", target: "HOME_TOKEN", value: "a-value-at-home", targets: [{ tag: "laptop" }] });
    await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: org });
    const own = await addHost(["laptop"]);
    expect(await codeOf(adminKey, "POST", `/hosts/${own}/move`, { targetEmail: LIVE_ADMIN })).toBe("TAG_GRANTS_CREDENTIALS");
    expect(await codeOf(admin, "POST", `/hosts/${own}/move`, { targetEmail: LIVE_ADMIN })).toBe("ok");
    await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: null });
    const [home] = (await ok(admin, "GET", "/host-credentials")).credentials as { hosts: { hostId: string; state: string; changedAt: string | null }[] }[];
    await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: org });
    expect(home?.hosts).toMatchObject([{ hostId: own, state: "waiting" }]);
    // Recorded with the move, not only worked out for the list.
    expect(home?.hosts[0]?.changedAt).not.toBeNull();
  });

  it("[TC-PDHOST-095] a code or a token of a host that receives one is made only for the signed-in administrator", async () => {
    for (const host of [vaulted, direct]) {
      const token = await ok(admin, "POST", `/hosts/${host}/tokens`, { name: "by hand" });
      const doors: [string, unknown?][] = [
        [`/hosts/${host}/enrollments`, {}],
        [`/hosts/${host}/tokens`, { name: "sneaked" }],
      ];
      for (const [path, body] of doors) {
        for (const who of [writeKey, adminKey]) expect([path, await codeOf(who, "POST", path, body)]).toEqual([path, "HOST_HOLDS_CREDENTIALS"]);
        expect([path, await codeOf(member, "POST", path, body)]).toEqual([path, "FLEET_ADMIN_REQUIRED"]);
      }
      const rotate = `/hosts/${host}/tokens/${String(token.id)}/rotate`;
      expect(await codeOf(adminKey, "POST", rotate)).toBe("HOST_HOLDS_CREDENTIALS");
      for (const who of [writeKey, adminKey]) {
        const answer = await tool(who, "host_install_command", { hostId: host, confirm: true });
        expect([answer.failed, answer.text.includes("HOST_HOLDS_CREDENTIALS")]).toEqual([true, true]);
      }
      // The refused rotation left the old token as it was.
      const tokens = await ok(admin, "GET", `/hosts/${host}/tokens`) as unknown as { id: string; revokedAt: string | null }[];
      expect(tokens.map(({ id, revokedAt }) => [id, revokedAt])).toEqual([[String(token.id), null]]);
      expect(await codeOf(admin, "POST", rotate)).toBe("ok");
      expect(await codeOf(admin, "POST", `/hosts/${host}/enrollments`, {})).toBe("ok");
    }
    // A host's own MCP key, which knows no person.
    const hostKey = await ok(admin, "POST", `/hosts/${vaulted}/mcp-keys`, { label: "cli", expiresInDays: 30, scopes: ["read", "write"] });
    const answer = await tool({ "x-api-key": String(hostKey.key) }, "host_install_command", { confirm: true });
    expect([answer.failed, answer.text.includes("HOST_HOLDS_CREDENTIALS")]).toEqual([true, true]);
  });

  it("[TC-PDHOST-095] a new host with the tag still gets its code from the administrator, and the code can be spent", async () => {
    const created = await ok(admin, "POST", "/hosts", { label: label(), tags: ["vault"] }) as { id: string; enrollment: { code: string } | null };
    expect(created.enrollment?.code).toBeTruthy();
    const spent = await api.ask({}, "POST", "/agent/enroll", { code: created.enrollment?.code });
    expect([spent.status, spent.body.hostId]).toEqual([201, created.id]);
  });

  it("[TC-PDHOST-096] where no credential is involved, keys and MCP do all of this as before", async () => {
    const created = await ok(writeKey, "POST", "/hosts", { label: label(), tags: ["free", "Vault"] }) as { id: string; enrollment: unknown };
    expect(created.enrollment).toBeTruthy();
    expect(await codeOf(writeKey, "PATCH", `/hosts/${created.id}`, { tags: ["free", "more"] })).toBe("ok");
    const token = await ok(writeKey, "POST", `/hosts/${created.id}/tokens`, { name: "one" });
    expect(await codeOf(adminKey, "POST", `/hosts/${created.id}/tokens/${String(token.id)}/rotate`)).toBe("ok");
    expect(await codeOf(writeKey, "POST", `/hosts/${created.id}/enrollments`, {})).toBe("ok");
    expect(await syncTags(adminKey, created.id, ["free", "synced"])).toBe("ok");
    for (const [name, args] of [
      ["host_create", { label: label(), tags: ["free"] }],
      ["host_update", { hostId: created.id, tags: ["free", "again"] }],
      ["host_install_command", { hostId: created.id, confirm: true }],
    ] as const) expect([name, await tool(writeKey, name, args)]).toMatchObject([name, { failed: false }]);
    expect(await tagsOf(created.id)).toEqual(["free", "again"]);
    // On a host that has such a tag, everything but the tag is still theirs to change.
    expect(await codeOf(writeKey, "PATCH", `/hosts/${vaulted}`, { description: "rack 3", tags: ["vault", "free"] })).toBe("ok");
  });

  it("[TC-PDHOST-097] a key may take the tag off, and the audit entry has the tags before and after", async () => {
    const host = await addHost(["vault", "free"]);
    expect(await codeOf(writeKey, "PATCH", `/hosts/${host}`, { tags: ["free"] })).toBe("ok");
    expect(await latest("host.update")).toMatchObject({ tags: { before: ["vault", "free"], after: ["free"] } });
    // Its code is anybody's again.
    expect(await codeOf(writeKey, "POST", `/hosts/${host}/enrollments`, {})).toBe("ok");
    await ok(admin, "PATCH", `/hosts/${host}`, { description: "no tags here" });
    expect(JSON.stringify(await latest("host.update") ?? {})).not.toContain("before");
    expect((await tool(writeKey, "host_update", { hostId: host, tags: [] })).failed).toBe(false);
    expect(JSON.stringify(await latest("mcp.tool.host_update"))).toContain(JSON.stringify({ before: ["free"], after: [] }));
  });

  it("[TC-PDHOST-098] the preview is the administrator's alone too", async () => {
    const body = { kind: "env", target: "GH", targets: [{ tag: "vault" }] };
    for (const who of [writeKey, adminKey]) expect(await codeOf(who, "POST", "/host-credentials/preview", body)).toBe("CREDENTIAL_PERSON_REQUIRED");
    expect(await codeOf(member, "POST", "/host-credentials/preview", body)).toBe("FLEET_ADMIN_REQUIRED");
    const { hosts } = await ok(admin, "POST", "/host-credentials/preview", body) as { hosts: { hostId: string; outcome: string }[] };
    // `gh` already has that variable by the same tag.
    expect(hosts.find(({ hostId }) => hostId === vaulted)?.outcome).toBe("conflict");
  });
});
