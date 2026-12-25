import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { AT, keyDoors, type Json, type Key, type KeyDoors, type Said } from "../key-permissions/key-doors.fixture";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** What `users:approve` lets an API key do, asked of the running API over REST and MCP, with sign-ups that wait for approval. */

const PASSWORD = "Live-api-test-passw0rd!";
let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let organizationId: string;

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error", AUTH_REQUIRE_SIGNUP_APPROVAL: "true" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/account/settings", { teams: true });
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
}, 60_000);
afterAll(async () => { await api?.stop(); });

/** A Better Auth route, with the Origin its own check asks for. */
async function auth(who: Who, path: string, body: unknown): Promise<{ status: number; body: Json; cookie: string }> {
  const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...who }, body: JSON.stringify(body) });
  return { status: response.status, body: (await response.json()) as Json, cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ") };
}

const signsIn = async (email: string): Promise<number> => (await auth({}, "/sign-in/email", { email, password: PASSWORD })).status;

interface Waiting { id: string; email: string; name: string }
let signUps = 0;
async function signUp(): Promise<Waiting> {
  const name = `new ${(signUps += 1)}`;
  const email = `new${signUps}@example.com`;
  expect((await auth({}, "/sign-up/email", { email, password: PASSWORD, name })).status).toBe(200);
  const found = (await doors.ok(owner, "GET", `/admin/users?search=${encodeURIComponent(email)}`)).items as Json[];
  expect(found[0]).toMatchObject({ signupApproved: false });
  return { id: String(found[0]!.id), email, name };
}
const stillWaits = async ({ email }: Waiting): Promise<void> => {
  const found = (await doors.ok(owner, "GET", `/admin/users?search=${encodeURIComponent(email)}`)).items as Json[];
  expect([email, found[0]!.signupApproved]).toEqual([email, false]);
};

interface Door { name: string; approve(key: Key, body: Json): Promise<Said> }
const DOORS: Door[] = [
  { name: "REST", approve: (key, body) => doors.rest(key, "POST", "/people/approvals", body) },
  { name: "MCP", approve: (key, body) => doors.tool(key, "user_approve", body) },
];

async function approver(): Promise<{ key: Key; held: string }> {
  const key = await doors.makeKey("admin");
  return { key, held: (await doors.give(key, "users:approve")).id };
}

/** Both doors refuse, naming the missing permission, and the account waits on. */
async function refused(key: Key, who: Waiting, at: Door[] = DOORS): Promise<void> {
  for (const door of at) {
    for (const confirm of [false, true]) {
      const said = await door.approve(key, { userId: who.id, confirm });
      expect([door.name, confirm, said.code?.split("(")[0]]).toEqual([door.name, confirm, "API_KEY_FORBIDDEN"]);
      expect(said.text).toContain("users:approve");
      expect(said.text).not.toContain(who.email);
    }
  }
  await stillWaits(who);
}

describe("a key with users:approve", () => {
  it("[TC-PDMCP-495] approves a waiting person, who can then sign in, with one answer over REST and MCP", async () => {
    const { key } = await approver();
    const answers: Json[] = [];
    for (const door of DOORS) {
      const who = await signUp();
      expect(await signsIn(who.email)).toBe(403);
      const said = await door.approve(key, { userId: who.id, confirm: true });
      expect(said.body).toEqual({ userId: who.id, name: who.name, email: who.email, emailVerified: false, createdAt: expect.any(String), approved: true });
      expect(said.text).not.toContain("token");
      answers.push(said.body);
      expect(await signsIn(who.email)).toBe(200);
      expect((await door.approve(key, { userId: who.id, confirm: true })).code?.split("(")[0]).toBe("USER_NOT_PENDING");
    }
    expect(Object.keys(answers[0]!)).toEqual(Object.keys(answers[1]!));
  });

  it("[TC-PDMCP-495] refuses unknown fields over REST and MCP, and a person's own session", async () => {
    const { key } = await approver();
    const who = await signUp();
    for (const door of DOORS) {
      const said = await door.approve(key, { userId: who.id, confirm: true, role: "admin" });
      expect([door.name, said.status === 200]).toEqual([door.name, false]);
      expect(said.text).toContain(door.name === "REST" ? "VALIDATION_ERROR" : "role");
    }
    const person = await api.ask(owner, "POST", "/people/approvals", { userId: who.id, confirm: true });
    expect([person.status, person.code]).toEqual([403, "API_KEY_REQUIRED"]);
    await stillWaits(who);
  });

  it("[TC-PDMCP-500] without confirm: true says the name, the address and whether it is verified, and changes nothing", async () => {
    const { key } = await approver();
    const who = await signUp();
    for (const door of DOORS) {
      for (const body of [{ userId: who.id }, { userId: who.id, confirm: false }]) {
        const said = await door.approve(key, body);
        expect([door.name, said.body]).toEqual([door.name, { userId: who.id, name: who.name, email: who.email, emailVerified: false, createdAt: expect.any(String), approved: false }]);
      }
    }
    await stillWaits(who);
    expect(await signsIn(who.email)).toBe(403);
  });

  it("[TC-PDMCP-496] is refused without the permission, by a lower tier, and when it ran out or was taken back", async () => {
    const who = await signUp();
    await refused(await doors.makeKey("admin"), who);
    // A key below the admin tier is not offered the tool at all.
    const low = await doors.makeKey("write");
    await refused(low, who, [DOORS[0]!]);
    expect((await doors.tool(low, "user_approve", { userId: who.id, confirm: true })).text).toContain("not found");
    const ran = await approver();
    doors.runOut(ran.held);
    await refused(ran.key, who);
    const taken = await approver();
    await doors.ok(owner, "DELETE", `${AT}/${taken.held}`);
    await refused(taken.key, who);
  });

  it("[TC-PDMCP-496] is refused once the person who gave it is no server administrator", async () => {
    const who = await signUp();
    const second = await signUp();
    const { key } = await approver();
    expect((await DOORS[0]!.approve(key, { userId: second.id, confirm: true })).status).toBe(200);
    expect((await auth(owner, "/admin/set-role", { userId: second.id, role: "admin" })).status).toBe(200);
    const theirs: Who = { cookie: (await auth({}, "/sign-in/email", { email: second.email, password: PASSWORD })).cookie };
    await doors.ok(theirs, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const made = await doors.ok(theirs, "POST", "/account/api-keys", { name: "second", tier: "admin", scopes: [] });
    await doors.ok(theirs, "POST", AT, { keyId: String(made.id), permissions: ["users:approve"], days: 7 });
    const theirKey: Key = { id: String(made.id), who: { "x-api-key": String(made.key) }, text: String(made.key), name: "second" };
    expect((await DOORS[0]!.approve(theirKey, { userId: who.id })).status).toBe(200);
    expect((await auth(owner, "/admin/set-role", { userId: second.id, role: "user" })).status).toBe(200);
    await refused(theirKey, who);
  });

  it("[TC-PDMCP-497] is refused to a key made in an organization, permission or not", async () => {
    organizationId = String((await auth(owner, "/organization/create", { name: "Acme", slug: "acme" })).body.id);
    expect((await auth(owner, "/organization/set-active", { organizationId })).status).toBe(200);
    await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const { key } = await approver();
    expect((await auth(owner, "/organization/set-active", { organizationId: null })).status).toBe(200);
    const who = await signUp();
    for (const door of DOORS) {
      const said = await door.approve(key, { userId: who.id, confirm: true });
      expect([door.name, said.code?.split("(")[0]]).toEqual([door.name, "API_KEY_FORBIDDEN"]);
      expect(said.text).toContain("outside any organization");
    }
    await stillWaits(who);
  });

  it("[TC-PDMCP-495] a write the database refuses answers over MCP as over REST, without the database's words", async () => {
    const { key } = await approver();
    const who = await signUp();
    const database = (sql: string): void => {
      const db = new Database(api.databaseFile);
      try { db.run("PRAGMA busy_timeout = 5000"); db.run(sql); } finally { db.close(); }
    };
    database(`CREATE TRIGGER refuse_approval BEFORE UPDATE OF signupApproved ON "user" BEGIN SELECT RAISE(ABORT, 'words-of-the-database'); END`);
    try {
      for (const door of DOORS) {
        const said = await door.approve(key, { userId: who.id, confirm: true });
        expect([door.name, said.code?.split("(")[0]]).toEqual([door.name, "INTERNAL_ERROR"]);
        expect(said.text).not.toContain("words-of-the-database");
      }
    } finally {
      database("DROP TRIGGER refuse_approval");
    }
    await stillWaits(who);
  });

  it("[TC-PDMCP-495] an account that waits still waits with sign-up approval switched off, and may be approved, as on the web", async () => {
    const { key } = await approver();
    const who = await signUp();
    await doors.ok(owner, "PUT", "/account/auth-config", { server: { requireSignupApproval: false } });
    try {
      await stillWaits(who);
      expect(await signsIn(who.email)).toBe(403);
      expect((await DOORS[0]!.approve(key, { userId: who.id, confirm: true })).body.approved).toBe(true);
      expect(await signsIn(who.email)).toBe(200);
    } finally {
      await doors.ok(owner, "PUT", "/account/auth-config", { server: { requireSignupApproval: true } });
    }
  });

  it("[TC-PDMCP-501] leaves one user.update row with the person, the key and the permission, from either door", async () => {
    const { key, held } = await approver();
    for (const door of DOORS) {
      const who = await signUp();
      const before = doors.audits("user.update").length;
      await door.approve(key, { userId: who.id });
      expect(doors.audits("user.update")).toHaveLength(before);
      await door.approve(key, { userId: who.id, confirm: true });
      const rows = doors.audits("user.update").slice(before);
      expect(rows).toEqual([{ apiKey: { id: key.id, name: key.name }, permission: { id: held, name: "users:approve" }, changed: ["signupApproved"] }]);
    }
  });
});
