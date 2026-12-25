import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type Json, type Key, keyDoors, type KeyDoors } from "../key-permissions/key-doors.fixture";
import { FLAG_DEFAULTS } from "../settings/flag-defaults";
import { settableFlags } from "../settings/person-only-settings";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/**
 * What an API key may not change about how people sign in, sign up and join an organization, asked of the running
 * API: the person's own administrator account is behind the key each time, so only the key is what is refused.
 */

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let org: string;
let admin: Key;

const AUTH_CONFIG = "/account/auth-config";
const PERSON_ONLY = { status: 403, code: "API_KEY_FORBIDDEN(surface)" };
const read = (path: string): Promise<Json> => doors.ok(owner, "GET", path);
/** The audit log as a list: the route answers an array, not an object. */
async function entries(who: Who, query = "limit=100"): Promise<Json[]> {
  const answer = await fetch(`http://127.0.0.1:${api.port}/audit-logs?${query}`, { headers: who });
  expect(answer.status).toBe(200);
  return await answer.json() as Json[];
}

beforeAll(async () => {
  api = await startLiveApi();
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  org = String((await doors.ok(owner, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  await doors.ok(owner, "POST", "/api/auth/organization/set-active", { organizationId: org });
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  admin = await doors.makeKey();
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("the sign-in settings", () => {
  it("[TC-PDMCP-489] are changed by a signed-in administrator and by no key of theirs, which still reads them", async () => {
    const before = await read(AUTH_CONFIG);
    const changes = [
      { smtp: { enabled: true, host: "mail.example.com", port: 2525, secure: false, user: "", from: "x@example.com" } },
      { providers: { github: { enabled: true, clientId: "id", clientSecret: "made-up" } } },
      { server: { requireSignupApproval: false } }, {},
    ];
    for (const key of [admin, await doors.makeKey("write")]) {
      for (const change of changes) expect(await doors.rest(key, "PUT", AUTH_CONFIG, change)).toMatchObject(PERSON_ONLY);
    }
    // A read key is refused before that, for what it sends anywhere.
    expect(await doors.rest(await doors.makeKey("read"), "PUT", AUTH_CONFIG, {})).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN(read-only)" });
    expect(await read(AUTH_CONFIG)).toEqual(before);
    expect(await doors.rest(admin, "GET", AUTH_CONFIG)).toMatchObject({ status: 200, body: before });

    await doors.ok(owner, "PUT", AUTH_CONFIG, { smtp: { host: "mail.example.com" }, server: { requireSignupApproval: true } });
    expect(await read(AUTH_CONFIG)).toMatchObject({ smtp: { host: "mail.example.com" }, server: { requireSignupApproval: true } });
    await doors.ok(owner, "PUT", AUTH_CONFIG, { server: { requireSignupApproval: false } });
  });

  it("[TC-PDMCP-489] include the switches of authentication; a key changes the ones MCP lets it, and none of a request that names another", async () => {
    const before = await read("/account/capabilities");
    const refused = Object.keys(FLAG_DEFAULTS).filter((name) => !settableFlags().includes(name));
    expect(refused).toEqual(expect.arrayContaining(["require2fa", "twoFactor", "magicLink", "passkey", "apiKey", "teamSharing", "mcpEnabled"]));
    for (const name of refused) {
      for (const value of [true, false]) {
        expect([name, await doors.rest(admin, "PUT", "/account/settings", { automationEnabled: true, [name]: value })]).toMatchObject([name, PERSON_ONLY]);
      }
    }
    expect(await read("/account/capabilities")).toEqual(before);

    expect((await doors.rest(admin, "PUT", "/account/settings", { automationEnabled: true })).status).toBe(200);
    expect(await read("/account/capabilities")).toMatchObject({ appFlags: { automationEnabled: true } });
    await doors.ok(owner, "PUT", "/account/settings", { magicLink: false, teamSharing: true });
    expect(await read("/account/capabilities")).toMatchObject({ magicLink: false, appFlags: { teamSharing: true } });
    await doors.ok(owner, "PUT", "/account/settings", { magicLink: true, teamSharing: false });
  });

  it("[TC-PDMCP-489] requests at the same time are each judged by who sent it", async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, async (_, index) => {
      const byKey = index % 2 === 0;
      const { status } = await api.ask(byKey ? admin.who : owner, "PUT", "/account/settings", { magicLink: true });
      return [byKey, status];
    }));
    expect(answers.filter(([byKey, status]) => status !== (byKey ? 403 : 200))).toEqual([]);
  });
});

describe("the operator webhook", () => {
  const CONFIG = "/admin/notifier/config";

  it("[TC-PDMCP-534] is given its address by a signed-in person and by no key, which still changes the rest", async () => {
    await doors.ok(owner, "PUT", CONFIG, { webhook: { enabled: false, url: "https://hooks.example.com/first" } });
    const before = await read(CONFIG);
    for (const url of ["https://hooks.example.com/other", " ", null]) {
      const answer = await doors.rest(admin, "PUT", CONFIG, { email: { recipients: ["ops@example.com"] }, webhook: { enabled: true, url } });
      expect([url, answer]).toMatchObject([url, { ...PERSON_ONLY, body: { error: { details: { refused: ["webhook.url"] } } } }]);
      expect(answer.text).toContain("every operator alert is sent there");
    }
    expect(await read(CONFIG)).toEqual(before);

    const rest = { email: { enabled: false, recipients: ["ops@example.com"] }, webhook: { enabled: false } };
    expect((await doors.rest(admin, "PUT", CONFIG, rest)).status).toBe(200);
    expect((await doors.rest(admin, "PUT", CONFIG, { webhook: { url: "" } })).status).toBe(200);
    expect(await read(CONFIG)).toMatchObject({ email: { recipients: ["ops@example.com"] }, webhook: { hasUrl: true } });
  });

  it("[TC-PDMCP-534] is judged by who sent each of the requests at the same time", async () => {
    const answers = await Promise.all(Array.from({ length: 40 }, async (_, index) => {
      const byKey = index % 2 === 0;
      const { status } = await api.ask(byKey ? admin.who : owner, "PUT", CONFIG, { webhook: { url: "https://hooks.example.com/first" } });
      return [byKey, status];
    }));
    expect(answers.filter(([byKey, status]) => status !== (byKey ? 403 : 200))).toEqual([]);
  });

  it("[TC-PDMCP-534] at an address inside the network gets nothing, and the answer to a test says why", async () => {
    let heard = 0;
    const inside = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => { heard += 1; return new Response("ok"); } });
    try {
      await doors.ok(owner, "PUT", CONFIG, { webhook: { enabled: true, url: `http://127.0.0.1:${inside.port}/alerts` } });
      const error = "private address not allowed; add the host to NOTIFY_PRIVATE_HOSTS";
      const { channels } = await doors.ok(owner, "POST", "/admin/notifier/test");
      expect(channels).toContainEqual({ channel: "webhook", ok: false, skipped: false, error });
      expect((await doors.tool(admin, "notifier_test", {})).text).toContain(error);
      expect(heard).toBe(0);
    } finally {
      await doors.ok(owner, "PUT", CONFIG, { webhook: { enabled: false, url: null } });
      await inside.stop(true);
    }
  });
});

describe("the site settings", () => {
  it("[TC-PDMCP-490] keep sign-up for a person, over REST as over MCP, and a key changes the others", async () => {
    await doors.ok(owner, "PUT", "/site/settings", { name: "Before", allowSignup: "false" });
    for (const value of ["true", "false", ""]) {
      const asked = { name: "By key", allowSignup: value };
      expect(await doors.rest(admin, "PUT", "/site/settings", asked)).toMatchObject({ status: 400, code: "SITE_SETTING_PERSON_ONLY" });
      expect((await doors.tool(admin, "site_settings_set", { settings: asked })).code).toBe("SITE_SETTING_PERSON_ONLY");
    }
    // As a form, which the route reads as well.
    const form = await fetch(`http://127.0.0.1:${api.port}/site/settings`, { method: "PUT", headers: admin.who, body: new URLSearchParams({ allowSignup: "true" }) });
    expect(form.status).toBe(400);
    expect(await read("/site/settings")).toMatchObject({ name: "Before", allowSignup: "false" });

    expect((await doors.rest(admin, "PUT", "/site/settings", { name: "By key", footerText: "hello" })).status).toBe(200);
    expect(await read("/site/settings")).toMatchObject({ name: "By key", footerText: "hello", allowSignup: "false" });
    await doors.ok(owner, "PUT", "/site/settings", { allowSignup: "true" });
    expect(await read("/site/settings")).toMatchObject({ allowSignup: "true" });
  });
});

describe("an organization's people", () => {
  it("[TC-PDMCP-491] a key reads that somebody was invited, and not the id that accepts it; a person reads both", async () => {
    const email = "invited@example.com";
    const { id } = await doors.ok(owner, "POST", "/api/auth/organization/invite-member", { email, role: "member", organizationId: org });
    const about = (rows: Json[]): Json | undefined => rows.find(({ targetLabel }) => targetLabel === email);
    // What is stored has it, as the rows from before this do: a person sees it.
    expect(about(await entries(owner))).toMatchObject({ targetType: "invitation", targetId: id });

    for (const query of ["limit=100", `target=${email}`]) {
      const rows = await entries(admin.who, query);
      expect(about(rows)).toMatchObject({ targetType: "invitation", targetId: null });
      expect(JSON.stringify(rows)).not.toContain(String(id));
    }
    const said = await doors.tool(admin, "audit_logs_list", { limit: 100 });
    expect(about(said.body.entries as Json[])).toMatchObject({ targetType: "invitation", targetId: null });
    expect(said.text).not.toContain(String(id));
    // Nothing else is taken from a row.
    const made = (rows: Json[]): Json | undefined => rows.find(({ targetType }) => targetType === "organization");
    expect(made(await entries(admin.who))).toEqual(made(await entries(owner)));
  });

  it("[TC-PDMCP-492] nobody is added by a key: it is refused at the address, before the request is read, and nothing stays", async () => {
    const { id } = await api.signIn("newcomer@example.com");
    const body = { organizationId: org, userId: id, role: "member" };
    const members = async (): Promise<string> => JSON.stringify(await read(`/api/auth/organization/get-full-organization?organizationId=${org}`));
    for (const asked of [body, { ...body, role: "owner" }, {}]) expect(await doors.rest(admin, "POST", "/account/org-member", asked)).toMatchObject({ status: 403, code: "API_KEY_FORBIDDEN(organization)" });
    expect(await members()).not.toContain(id);
    expect((await entries(owner)).filter(({ action }) => action === "organization.member_add")).toEqual([]);

    expect((await api.ask(owner, "POST", "/account/org-member", body)).status).toBe(201);
    expect(await members()).toContain(id);
  });
});
