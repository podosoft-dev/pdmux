import { Database } from "bun:sqlite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { AT, keyDoors, type Json, type Key, type KeyDoors } from "../key-permissions/key-doors.fixture";
import { startFakeSmtp, type FakeSmtp } from "../testing/fake-smtp";
import { LIVE_ADMIN, LIVE_PAGE, LIVE_PASSWORD, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";

/**
 * What `organizations:invite` lets an API key do, asked of the running API over REST and MCP, with a mail server that
 * keeps what it gets. The boss is a server administrator whose keys these are, and owns every organization here but Mates.
 */

let api: LiveApi;
let smtp: FakeSmtp;
let boss: Who;
let bossId: string;
let mate: Who;
let doors: KeyDoors;
let mates: string;
/** Made anew for each test: the organization, a key made in it, and the giving of its permission. */
let acme: string;
let key: Key;
let giving: string;
let nth = 0;

const INVITE = "/people/invitations";
const HOUR = 3_600_000;

async function auth(who: Who, path: string, body: unknown): Promise<{ status: number; code: string | null; body: Json }> {
  const answer = await api.ask(who, "POST", `/api/auth${path}`, body);
  return answer;
}
async function authOk(who: Who, path: string, body: unknown): Promise<Json> {
  const { status, code, body: said } = await auth(who, path, body);
  if (status !== 200) throw new Error(`${path}: ${status} ${String(code)}`);
  return said;
}

function database<T>(work: (db: Database) => T): T {
  const db = new Database(api.databaseFile);
  try {
    db.run("PRAGMA busy_timeout = 5000");
    return work(db);
  } finally { db.close(); }
}
const rows = <T>(sql: string, ...given: string[]): T[] => database((db) => db.query(sql).all(...given) as T[]);
/** Puts a row in a state no route makes. */
const write = (sql: string, ...given: (string | number | null)[]): void => { database((db) => db.query(sql).run(...given)); };

interface Row { id: string; email: string; role: string; status: string; expiresAt: string }
const invitations = (): Row[] => rows<Row>('SELECT "id", "email", "role", "status", "expiresAt" FROM "invitation" WHERE "organizationId" = ? ORDER BY "createdAt", "id"', acme);
const membersOf = (organizationId: string): Record<string, string> =>
  Object.fromEntries(rows<{ email: string; role: string }>('SELECT u."email", m."role" FROM "member" m JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ?', organizationId).map(({ email, role }) => [email, role]));

async function keyIn(organizationId: string | null): Promise<Key> {
  await authOk(boss, "/organization/set-active", { organizationId });
  if (organizationId) await doors.ok(boss, "PUT", "/fleet/settings", { mcpUserTokens: true });
  const made = await doors.makeKey("admin");
  await authOk(boss, "/organization/set-active", { organizationId: null });
  return made;
}

/** Somebody with an approved account, and how they sign requests. */
async function guest(): Promise<{ email: string; id: string; who: Who }> {
  nth += 1;
  const email = `guest${nth}@example.com`;
  return { email, ...(await api.signIn(email)) };
}
/** An approved account nobody signs in to, without the time a password takes. */
function account(email: string): string {
  const now = new Date().toISOString();
  write('INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt", "signupApproved") VALUES (?, ?, ?, 1, ?, ?, 1)', `id-${email}`, email, email, now, now);
  return email;
}

const invite = (email: string, asking = key) => doors.rest(asking, "POST", INVITE, { email, confirm: true });
const linkOf = (email: string): string => /accept-invitation\/([0-9A-Za-z_-]+)/.exec(smtp.mails.filter(({ to }) => to === email).at(-1)?.text ?? "")?.[1] ?? "";
const inviteAsPerson = (who: Who, email: string, more: Json = {}) => auth(who, "/organization/invite-member", { email, role: "member", organizationId: acme, ...more });
/** The same account by the session token that phones and API clients send, with no cookie. */
async function byToken(email: string): Promise<{ authorization: string }> {
  const answer = await fetch(`http://127.0.0.1:${api.port}/api/auth/sign-in/email`, {
    method: "POST", headers: { "content-type": "application/json", origin: LIVE_PAGE }, body: JSON.stringify({ email, password: LIVE_PASSWORD }),
  });
  const token = answer.headers.get("set-auth-token");
  if (!token) throw new Error(`No session token for ${email}: ${answer.status}`);
  return { authorization: `Bearer ${token}` };
}
const accept = async (who: Who, invitationId: string): Promise<string> => {
  const { status, code } = await auth(who, "/organization/accept-invitation", { invitationId });
  return status === 200 ? "ok" : String(code);
};

beforeAll(async () => {
  smtp = startFakeSmtp();
  api = await startLiveApi({ LOG_LEVEL: "info", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtp.port) });
  const admin = await api.signIn(LIVE_ADMIN);
  boss = admin.who;
  bossId = admin.id;
  doors = keyDoors(api, boss);
  await doors.ok(boss, "PUT", "/account/settings", { organization: true, teams: true });
  await doors.ok(boss, "PUT", "/fleet/settings", { mcpUserTokens: true });
  mate = (await api.signIn("mate@example.com")).who;
  mates = String((await authOk(mate, "/organization/create", { name: "Mates", slug: "mates" })).id);
  await doors.ok(mate, "POST", "/account/org-member", { organizationId: mates, userId: bossId, role: "member" });
}, 60_000);
beforeEach(async () => {
  nth += 1;
  smtp.refuse(false);
  acme = String((await authOk(boss, "/organization/create", { name: `Acme ${nth}`, slug: `acme-${nth}` })).id);
  key = await keyIn(acme);
  giving = (await doors.give(key, "organizations:invite")).id;
}, 30_000);
afterAll(async () => { await api?.stop(); smtp?.stop(); });

describe("a key with organizations:invite", () => {
  it("[TC-PDMCP-513] says what a member may do, invites by mail once confirmed, over REST and MCP, and who accepts is an ordinary member", async () => {
    const [ann, bob] = [await guest(), await guest()];
    for (const label of ["one", "two"]) write('INSERT INTO "hosts" ("id", "organizationId", "label") VALUES (?, ?, ?)', crypto.randomUUID(), acme, label);
    const sessions = rows('SELECT "id" FROM "session"').length;
    const mails = smtp.mails.length;

    const plan = await doors.rest(key, "POST", INVITE, { email: ann.email.toUpperCase() });
    expect([plan.status, plan.code]).toEqual([400, "INVITE_CONFIRMATION_REQUIRED"]);
    const { message, details } = plan.body.error as { message: string; details: Json };
    expect(details.plan).toMatchObject({ email: ann.email, emailVerified: false, organization: { id: acme }, role: "member", hosts: 2, hours: 48 });
    expect((await doors.rest(key, "POST", INVITE, { email: ann.email, confirm: false })).code).toBe("INVITE_CONFIRMATION_REQUIRED");
    const told = await doors.tool(key, "organization_invite", { email: bob.email });
    expect(told.body).toMatchObject({ pdmux: "dry-run", retryWith: { email: bob.email, confirm: true } });
    for (const [who, text] of [[ann, message], [bob, told.text]] as const) {
      for (const part of [who.email, `Acme ${nth - 2}`, "type commands on every host of the organization, 2 now", "48 hours"]) expect(text).toContain(part);
    }
    expect([invitations(), smtp.mails.length]).toEqual([[], mails]);

    const byRest = await invite(ann.email);
    expect(byRest.status).toBe(201);
    expect(byRest.body).toEqual({
      invitation: { email: ann.email, role: "member", organization: { id: acme, name: `Acme ${nth - 2}` }, expiresAt: expect.any(String), permissionEndsAt: expect.any(String) },
      mail: "accepted",
    });
    const hours = (Date.parse(String((byRest.body.invitation as Json).expiresAt)) - Date.now()) / HOUR;
    expect([hours > 47.9, hours <= 48]).toEqual([true, true]);
    const byTool = await doors.tool(key, "organization_invite", told.body.retryWith as Json);
    expect(byTool.body.result ?? byTool.body).toMatchObject({ invitation: { email: bob.email, role: "member" }, mail: "accepted" });

    expect(rows('SELECT "id" FROM "session"').length).toBe(sessions);
    expect(smtp.mails.slice(mails).map(({ to }) => to)).toEqual([ann.email, bob.email]);
    expect([await accept(ann.who, linkOf(ann.email)), await accept(bob.who, linkOf(bob.email))]).toEqual(["ok", "ok"]);
    expect(membersOf(acme)).toEqual({ [LIVE_ADMIN]: "owner", [ann.email]: "member", [bob.email]: "member" });

    const signed = { apiKey: { id: key.id, name: key.name }, permission: { id: giving, name: "organizations:invite" } };
    expect(doors.audits("key.permission.used").slice(-2)).toMatchObject([ann, bob].map(({ id, email }) => ({ did: "organization.invite", organizationId: acme, email, userId: id, role: "member", mail: "accepted", ...signed })));
    expect(doors.audits("organization.invite").at(-1)).toMatchObject({ organizationId: acme, role: "member", apiKey: signed.apiKey });
    expect(doors.audits("mcp.tool.organization_invite").slice(-2)).toMatchObject([{ confirmed: false, permission: signed.permission }, { confirmed: true, permission: signed.permission }]);
  }, 60_000);

  it("[TC-PDMCP-513] [TC-PDMCP-529] writes a name as text once in the mail, and leaves its link whole", async () => {
    write('UPDATE "organization" SET "name" = ? WHERE "id" = ?', "Fish & <Chips>", acme);
    const { email } = await guest();
    expect((await invite(email)).status).toBe(201);
    const mail = smtp.mails.find(({ to }) => to === email)!.text;
    expect(mail).toContain("join Fish &amp; &lt;Chips&gt;.");
    expect(mail).not.toContain("&amp;amp;");
    const link = /href="([^"]+accept-invitation\/[^"]+)"/.exec(mail)?.[1];
    expect(link?.endsWith(`/accept-invitation/${invitations()[0]!.id}`)).toBe(true);
  }, 60_000);

  it("[TC-PDMCP-513] is refused without the permission, outside its organization and with too low a role", async () => {
    const { email } = await guest();
    const both = async (asking: Key): Promise<[string | null, string | null]> => [(await invite(email, asking)).code, (await doors.tool(asking, "organization_invite", { email, confirm: true })).code];
    const plain = await keyIn(acme);
    await doors.give(plain, "teams:manage");
    expect(await both(plain)).toEqual(["API_KEY_FORBIDDEN", "API_KEY_FORBIDDEN"]);
    expect((await invite(email, plain)).text).toContain("missing permission: organizations:invite");
    // And the other way round: this one makes no team, but reads whom it would invite.
    expect((await doors.rest(key, "POST", "/people/teams", { name: "x", confirm: true })).code).toBe("API_KEY_FORBIDDEN");
    expect((await doors.rest(key, "GET", "/people/organizations")).body).toMatchObject({ organizations: [{ id: acme }] });
    const neither = await keyIn(acme);
    for (const refusal of [await doors.rest(neither, "GET", "/people/organizations"), await doors.tool(neither, "organizations_list", {})]) {
      expect([refusal.code, refusal.text.includes("missing permission: teams:manage or organizations:invite")]).toEqual(["API_KEY_FORBIDDEN", true]);
    }

    const loose = await keyIn(null);
    await doors.give(loose, "organizations:invite");
    expect(await both(loose)).toEqual(["API_KEY_FORBIDDEN(organization)", "API_KEY_FORBIDDEN"]);
    const low = await keyIn(mates);
    await doors.give(low, "organizations:invite");
    expect(await both(low)).toEqual(["ORGANIZATION_FORBIDDEN", "ORGANIZATION_FORBIDDEN"]);
    expect((await api.ask(boss, "POST", INVITE, { email, confirm: true })).code).toBe("API_KEY_REQUIRED");
    // The sign-in library's own door stays closed to it.
    expect((await auth(key.who, "/organization/invite-member", { email, role: "member", organizationId: acme })).code).toContain("API_KEY_FORBIDDEN");
    expect([invitations(), Object.keys(membersOf(mates)).length]).toEqual([[], 2]);
  }, 60_000);

  it("[TC-PDMCP-513] cancels the invitation and says so when the mail server refuses the mail", async () => {
    const { email } = await guest();
    smtp.refuse(true);
    const failed = await invite(email);
    expect([failed.status, failed.code]).toEqual([502, "INVITE_MAIL_FAILED"]);
    expect(invitations().map(({ status }) => status)).toEqual(["canceled"]);
    expect((await doors.tool(key, "organization_invite", { email, confirm: true })).code).toBe("INVITE_MAIL_FAILED");
    expect(doors.audits("key.permission.used").at(-1)).toMatchObject({ email, mail: "failed" });
    const ids = invitations().map(({ id }) => id);
    expect(ids).toHaveLength(2);
    // The mail server quoted the link in its refusal.
    for (const id of ids) expect([failed.text, api.logs()].some((text) => text.includes(id))).toBe(false);
    expect(await until(() => api.logs().includes("The mail of an invitation was not taken"))).toBe(true);
    // The address is free again.
    smtp.refuse(false);
    expect((await invite(email)).status).toBe(201);
  }, 60_000);

  it("[TC-PDMCP-514] shows the invitation's id and link in no answer, refusal, tool record, audit row or log line", async () => {
    const [ann, bob] = [await guest(), await guest()];
    const said = [
      await doors.rest(key, "POST", INVITE, { email: ann.email }), await invite(ann.email), await invite(ann.email),
      await doors.tool(key, "organization_invite", { email: bob.email }), await doors.tool(key, "organization_invite", { email: bob.email, confirm: true }),
      await doors.tool(key, "organization_invite", { email: bob.email, confirm: true }),
      await doors.rest(key, "GET", "/people/organizations"), await doors.tool(key, "organizations_list", {}),
    ].map(({ text }) => text);
    expect(said[2]).toContain("USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION");
    expect(said[6]).toContain(ann.email);
    // The audit log as this very key reads it.
    const log = await fetch(`http://127.0.0.1:${api.port}/audit-logs?limit=100`, { headers: { origin: LIVE_PAGE, ...key.who } });
    const read = await log.text();
    expect([log.status, read.includes("organization.invite"), read.includes("mcp.tool.organization_invite"), read.includes(bob.email)]).toEqual([200, true, true, true]);
    const ids = [linkOf(ann.email), linkOf(bob.email)];
    expect(invitations().map(({ id }) => id).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect(id.length).toBeGreaterThan(30);
      expect([...said, read, api.logs()].map((text) => text.includes(id))).toEqual([...said, read, ""].map(() => false));
      expect([...said, read].some((text) => text.includes("accept-invitation"))).toBe(false);
      // Nor is it kept anywhere but where Better Auth looks it up.
      expect(JSON.stringify(rows("SELECT * FROM api_key_permissions"))).not.toContain(id);
    }
  }, 60_000);

  it("[TC-PDMCP-514] keeps the id from a key in the audit rows written later, when somebody accepts or a person cancels", async () => {
    const [ann, bob, cat] = [await guest(), await guest(), await guest()];
    for (const { email } of [ann, bob]) expect((await invite(email)).status).toBe(201);
    expect((await inviteAsPerson(boss, cat.email)).status).toBe(200);
    const ids = [ann, bob, cat].map(({ email }) => linkOf(email));
    expect(await accept(ann.who, ids[0]!)).toBe("ok");
    for (const invitationId of [ids[1]!, ids[2]!]) await authOk(boss, "/organization/cancel-invitation", { invitationId });
    // The rows that a person reads do name them, so there is something to leave out.
    const stored = JSON.stringify(rows(`SELECT "targetId" FROM "audit_logs" WHERE "action" IN ('organization.invite_accept', 'organization.invite_cancel')`));
    expect(ids.map((id) => stored.includes(id))).toEqual([true, true, true]);
    const answer = await fetch(`http://127.0.0.1:${api.port}/audit-logs?limit=100`, { headers: { origin: LIVE_PAGE, ...key.who } });
    const read = await answer.text();
    const tool = await doors.tool(key, "audit_logs_list", { limit: 100 });
    expect(answer.status).toBe(200);
    for (const text of [read, tool.text]) {
      for (const part of ["organization.invite_accept", "organization.invite_cancel", cat.email]) expect(text).toContain(part);
      expect(ids.map((id) => id.length > 20 && !text.includes(id))).toEqual([true, true, true]);
    }
  }, 60_000);

  it("[TC-PDMCP-514] answers a database that fails with the plain internal error, and without its words", async () => {
    const { email } = await guest();
    database((db) => db.run(`CREATE TRIGGER failing BEFORE INSERT ON "invitation" BEGIN SELECT RAISE(ABORT, 'secret words of the database'); END`));
    let answers;
    try {
      answers = [await doors.tool(key, "organization_invite", { email, confirm: true }), await invite(email)];
    } finally {
      database((db) => db.run("DROP TRIGGER failing"));
    }
    expect(answers.map(({ code }) => code)).toEqual(["INTERNAL_ERROR", "INTERNAL_ERROR"]);
    expect(answers[0]!.text).toContain("Internal server error");
    for (const { text } of answers) expect(text).not.toMatch(/secret words|sqlite|constraint/i);
    expect(invitations()).toEqual([]);
    expect((await invite(email)).status).toBe(201);
  }, 60_000);

  it("[TC-PDMCP-515] invites nobody without an approved account, and says which it is", async () => {
    const [pending, banned, served, member] = [await guest(), await guest(), await guest(), await guest()];
    write('UPDATE "user" SET "signupApproved" = 0 WHERE "id" = ?', pending.id);
    write('UPDATE "user" SET "banned" = 1 WHERE "id" = ?', banned.id);
    write('UPDATE "user" SET "banned" = 1, "banExpires" = ? WHERE "id" = ?', new Date(Date.now() - HOUR).toISOString(), served.id);
    await doors.ok(boss, "POST", "/account/org-member", { organizationId: acme, userId: member.id, role: "member" });
    const mails = smtp.mails.length;
    const expected = [
      ["nobody@example.com", 404, "INVITE_NO_ACCOUNT"], [pending.email, 409, "INVITE_NOT_APPROVED"], [banned.email, 409, "INVITE_BANNED"],
      [member.email, 409, "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION"], [LIVE_ADMIN, 409, "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION"], ["not an address", 400, "VALIDATION_ERROR"],
    ] as const;
    for (const [email, status, code] of expected) {
      for (const confirm of [false, true]) {
        const byRest = await doors.rest(key, "POST", INVITE, { email, confirm });
        expect([email, confirm, byRest.status, byRest.code]).toEqual([email, confirm, status, code]);
        expect([email, confirm, (await doors.tool(key, "organization_invite", { email, confirm })).code]).toEqual([email, confirm, code]);
      }
    }
    expect([invitations(), smtp.mails.length]).toEqual([[], mails]);
    // A ban that is over is none.
    expect((await invite(served.email)).status).toBe(201);
  }, 60_000);

  it("[TC-PDMCP-516] takes no role, team or order to send again, and leaves an invitation of a person as it is", async () => {
    const [ann, bob] = [await guest(), await guest()];
    await authOk(boss, "/organization/invite-member", { email: ann.email, role: "admin", organizationId: acme });
    // Not the time it would get now.
    write('UPDATE "invitation" SET "expiresAt" = ? WHERE "email" = ?', new Date(Date.now() + HOUR).toISOString(), ann.email);
    const before = invitations();
    const mails = smtp.mails.length;
    for (const more of [{ role: "admin" }, { role: "member" }, { teamId: "any" }, { resend: true }, { resend: false }, { organizationId: mates }]) {
      for (const { email } of [ann, bob]) {
        const byRest = await doors.rest(key, "POST", INVITE, { email, confirm: true, ...more });
        expect([more, byRest.status, byRest.code]).toEqual([more, 400, "VALIDATION_ERROR"]);
        const byTool = await doors.tool(key, "organization_invite", { email, confirm: true, ...more });
        expect([more, byTool.status, byTool.text.includes(Object.keys(more)[0]!)]).toEqual([more, 0, true]);
      }
    }
    // Said before anybody is asked to confirm it, too.
    for (const confirm of [false, true]) expect((await doors.rest(key, "POST", INVITE, { email: ann.email, confirm })).code).toBe("USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION");
    expect((await doors.tool(key, "organization_invite", { email: ann.email, confirm: true })).code).toBe("USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION");
    expect([invitations(), smtp.mails.length]).toEqual([before, mails]);
    expect(before).toMatchObject([{ role: "admin", status: "pending" }]);
  }, 60_000);

  it("[TC-PDMCP-516] makes one invitation of two asked at once for one address", async () => {
    const { email } = await guest();
    const codes = (await Promise.all(Array.from({ length: 6 }, () => invite(email)))).map(({ code }) => code);
    expect(codes.filter((code) => code === null)).toHaveLength(1);
    expect(new Set(codes)).toEqual(new Set([null, "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION"]));
    expect(invitations()).toHaveLength(1);
  }, 60_000);

  it("[TC-PDMCP-517] makes none while fifty wait, when a person still can", async () => {
    const { email } = await guest();
    const wait = (index: number, until: number): void => write(
      'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      `w-${acme}-${index}`, acme, `w${index}@example.com`, "member", "pending", new Date(until).toISOString(), new Date().toISOString(), bossId,
    );
    for (let index = 0; index < 49; index += 1) wait(index, Date.now() + HOUR);
    // One whose time is over does not wait any more.
    wait(49, Date.now() - HOUR);
    expect((await doors.rest(key, "POST", INVITE, { email })).code).toBe("INVITE_CONFIRMATION_REQUIRED");
    wait(50, Date.now() + HOUR);
    expect([(await invite(email)).code, (await doors.rest(key, "POST", INVITE, { email })).code, (await doors.tool(key, "organization_invite", { email, confirm: true })).code]).toEqual(["INVITE_LIMIT", "INVITE_LIMIT", "INVITE_LIMIT"]);
    expect((await auth(boss, "/organization/invite-member", { email, role: "member", organizationId: acme })).status).toBe(200);
  }, 60_000);

  it("[TC-PDMCP-518] ends what waits when the permission is taken back, but not what a person sent, nor who joined", async () => {
    const [ann, bob, cat] = [await guest(), await guest(), await guest()];
    for (const { email } of [ann, bob]) expect((await invite(email)).status).toBe(201);
    await authOk(boss, "/organization/invite-member", { email: cat.email, role: "member", organizationId: acme });
    const link = linkOf(ann.email);
    // Whoever else has the link does not get in, as before.
    expect(await accept(cat.who, link)).not.toBe("ok");
    expect(await accept(bob.who, linkOf(bob.email))).toBe("ok");
    await doors.ok(boss, "DELETE", `${AT}/${giving}`);
    expect(await until(() => invitations().find(({ email }) => email === ann.email)?.status === "canceled")).toBe(true);
    expect(await accept(ann.who, link)).toBe("INVITATION_NOT_FOUND");
    // Also when it could not be cancelled, and when the permission is given anew.
    write('UPDATE "invitation" SET "status" = ? WHERE "id" = ?', "pending", link);
    expect(await accept(ann.who, link)).toBe("INVITATION_NOT_FOUND");
    await doors.give(key, "organizations:invite");
    expect(await accept(ann.who, link)).toBe("INVITATION_NOT_FOUND");
    expect(await accept(cat.who, linkOf(cat.email))).toBe("ok");
    expect(Object.keys(membersOf(acme)).sort()).toEqual([LIVE_ADMIN, bob.email, cat.email].sort());
  }, 60_000);

  it("[TC-PDMCP-518] lets nobody in once the permission ran out, the key is turned off or gone, or the address is another account's", async () => {
    const [ann, bob, cat] = [await guest(), await guest(), await guest()];
    expect((await invite(ann.email)).status).toBe(201);
    doors.runOut(giving);
    expect(await accept(ann.who, linkOf(ann.email))).toBe("INVITATION_NOT_FOUND");
    expect(invitations()).toMatchObject([{ status: "pending" }]);

    const second = await keyIn(acme);
    await doors.give(second, "organizations:invite");
    for (const { email } of [bob, cat]) expect((await invite(email, second)).status).toBe(201);
    // Cat's address goes to somebody the key did not invite.
    const other = await guest();
    write('UPDATE "user" SET "email" = ? WHERE "id" = ?', `was-${cat.email}`, cat.id);
    write('UPDATE "user" SET "email" = ? WHERE "id" = ?', cat.email, other.id);
    expect(await accept(other.who, linkOf(cat.email))).toBe("INVITATION_NOT_FOUND");
    write('UPDATE "apikey" SET "enabled" = 0 WHERE "id" = ?', second.id);
    expect(await accept(bob.who, linkOf(bob.email))).toBe("INVITATION_NOT_FOUND");
    write('UPDATE "apikey" SET "enabled" = 1 WHERE "id" = ?', second.id);
    expect((await api.ask(boss, "DELETE", `/account/api-keys/${second.id}`)).status).toBe(204);
    expect(await accept(bob.who, linkOf(bob.email))).toBe("INVITATION_NOT_FOUND");
    expect(Object.keys(membersOf(acme))).toEqual([LIVE_ADMIN]);
  }, 60_000);

  it("[TC-PDMCP-528] lets the invited account in by cookie and by session token alike, by a key's invitation and by a person's", async () => {
    for (const byKey of [true, false]) {
      const [ann, bob] = [await guest(), await guest()];
      for (const { email } of [ann, bob]) expect((await (byKey ? invite(email) : inviteAsPerson(boss, email))).status).toBeLessThan(300);
      expect([byKey, await accept(ann.who, linkOf(ann.email)), await accept(await byToken(bob.email), linkOf(bob.email))]).toEqual([byKey, "ok", "ok"]);
      expect(membersOf(acme)).toMatchObject({ [ann.email]: "member", [bob.email]: "member" });
    }
    // A person who invites signs in either way, too.
    const cat = await guest();
    expect((await inviteAsPerson(await byToken(LIVE_ADMIN), cat.email)).status).toBe(200);
    expect(await accept(cat.who, linkOf(cat.email))).toBe("ok");
  }, 60_000);

  it("[TC-PDMCP-528] refuses the same by cookie, by session token and by both: permission over, key gone, address of another account", async () => {
    const over = async (what: string, who: { email: string; who: Who }, link: string): Promise<void> => {
      const token = await byToken(who.email);
      for (const [how, signed] of [["cookie", who.who], ["token", token], ["both", { ...who.who, ...token }]] as const) {
        expect([what, how, await accept(signed, link)]).toEqual([what, how, "INVITATION_NOT_FOUND"]);
      }
    };
    const [ann, bob, cat, other] = [await guest(), await guest(), await guest(), await guest()];
    const second = await keyIn(acme);
    await doors.give(second, "organizations:invite");
    expect((await invite(ann.email)).status).toBe(201);
    for (const { email } of [bob, cat]) expect((await invite(email, second)).status).toBe(201);

    doors.runOut(giving);
    await over("permission over", ann, linkOf(ann.email));

    const link = linkOf(cat.email);
    const token = await byToken(other.email);
    write('UPDATE "user" SET "email" = ? WHERE "id" = ?', `was-${cat.email}`, cat.id);
    write('UPDATE "user" SET "email" = ? WHERE "id" = ?', cat.email, other.id);
    for (const signed of [other.who, token]) expect(await accept(signed, link)).toBe("INVITATION_NOT_FOUND");
    // One account's cookie beside another's token: Better Auth goes by the token.
    expect(await accept({ ...bob.who, ...token }, linkOf(bob.email))).toBe("INVITATION_NOT_FOUND");

    expect((await api.ask(boss, "DELETE", `/account/api-keys/${second.id}`)).status).toBe(204);
    await over("key gone", bob, linkOf(bob.email));
    expect(Object.keys(membersOf(acme))).toEqual([LIVE_ADMIN]);
    // Without any session it is refused as well.
    expect(await accept({}, linkOf(bob.email))).not.toBe("ok");
  }, 60_000);

  it("[TC-PDMCP-527] a key's invitation that is over is cancelled when a key or a person invites the address again, and its link stays dead", async () => {
    const [ann, bob, cat] = [await guest(), await guest(), await guest()];
    for (const { email } of [ann, bob, cat]) expect((await invite(email)).status).toBe(201);
    const old = Object.fromEntries([ann, bob, cat].map(({ email }) => [email, linkOf(email)]));
    // Given anew: another giving, so what the last one made is over.
    await doors.give(key, "organizations:invite");
    const statusOf = (id: string): string | undefined => invitations().find((row) => row.id === id)?.status;
    // To be asked is not to cancel.
    expect((await doors.rest(key, "POST", INVITE, { email: ann.email })).code).toBe("INVITE_CONFIRMATION_REQUIRED");
    expect(statusOf(old[ann.email]!)).toBe("pending");

    expect((await invite(ann.email)).status).toBe(201);
    expect((await inviteAsPerson(boss, bob.email.toUpperCase())).status).toBe(200);
    expect((await inviteAsPerson(await byToken(LIVE_ADMIN), cat.email, { resend: true, role: "admin" })).status).toBe(200);
    for (const { email, who } of [ann, bob, cat]) {
      expect([email, statusOf(old[email]!), linkOf(email) === old[email]]).toEqual([email, "canceled", false]);
      expect(await accept(who, old[email]!)).toBe("INVITATION_NOT_FOUND");
      expect(await accept(who, linkOf(email))).toBe("ok");
    }
    expect(membersOf(acme)).toEqual({ [LIVE_ADMIN]: "owner", [ann.email]: "member", [bob.email]: "member", [cat.email]: "admin" });
    // Each cancelled one is on record, with who invited the address again and never what it was accepted with.
    const cancelled = doors.audits("organization.invite_cancel").slice(-3);
    expect(cancelled.map((row) => [row.organizationId, Boolean(row.apiKey)])).toEqual([[acme, true], [acme, false], [acme, false]]);
    const stored = rows<{ actorId: string; targetId: string | null; targetLabel: string }>(`SELECT "actorId", "targetId", "targetLabel" FROM "audit_logs" WHERE "action" = 'organization.invite_cancel' ORDER BY "createdAt" DESC, rowid DESC LIMIT 3`).reverse();
    expect(stored).toEqual([ann, bob, cat].map(({ email }) => ({ actorId: bossId, targetId: null, targetLabel: email })));
    for (const id of Object.values(old)) expect(JSON.stringify([cancelled, stored])).not.toContain(id);
  }, 60_000);

  it("[TC-PDMCP-527] one that can still be accepted stays, unless a person who may invite sends it again", async () => {
    const [ann, member] = [await guest(), await guest()];
    await doors.ok(boss, "POST", "/account/org-member", { organizationId: acme, userId: member.id, role: "member" });
    expect((await invite(ann.email)).status).toBe(201);
    const old = linkOf(ann.email);
    const before = invitations();
    const already = "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION";
    expect([(await invite(ann.email)).code, (await inviteAsPerson(boss, ann.email)).code]).toEqual([already, already]);
    // Neither an ordinary member, nor somebody outside, nor nobody at all.
    for (const who of [member.who, mate, {}]) expect((await inviteAsPerson(who, ann.email, { resend: true })).status).toBeGreaterThanOrEqual(400);
    expect(invitations()).toEqual(before);

    expect((await inviteAsPerson(boss, ann.email, { resend: true })).status).toBe(200);
    const link = linkOf(ann.email);
    expect(link).not.toBe(old);
    expect(await accept(ann.who, old)).toBe("INVITATION_NOT_FOUND");
    // It is the person's own now: the key's permission has no part in it, and sent again it stays the same one.
    doors.runOut(giving);
    expect((await inviteAsPerson(boss, ann.email, { resend: true })).status).toBe(200);
    expect(linkOf(ann.email)).toBe(link);
    expect(await accept(ann.who, link)).toBe("ok");
  }, 60_000);

  it("[TC-PDMCP-519] makes twenty in an hour with one key, those that were cancelled included", async () => {
    const emails = Array.from({ length: 21 }, (_, index) => account(`many${index}-${nth}@example.com`));
    for (const email of emails.slice(0, 20)) expect([email, (await invite(email)).code]).toEqual([email, null]);
    for (const { id } of invitations()) await authOk(boss, "/organization/cancel-invitation", { invitationId: id });
    const last = emails[20]!;
    const refused = await invite(last);
    expect([refused.status, refused.code]).toEqual([429, "INVITE_HOURLY_LIMIT"]);
    const again = Date.parse(String(((refused.body.error as Json).details as Json).again));
    expect([again > Date.now() + HOUR * 0.9, again <= Date.now() + HOUR]).toEqual([true, true]);
    expect((await doors.tool(key, "organization_invite", { email: last, confirm: true })).code).toBe("INVITE_HOURLY_LIMIT");
    expect(invitations().filter(({ status }) => status === "pending")).toEqual([]);
    // It is the key's, not the organization's; and an hour later there is room for one more.
    const other = await keyIn(acme);
    await doors.give(other, "organizations:invite");
    expect((await doors.rest(other, "POST", INVITE, { email: last })).code).toBe("INVITE_CONFIRMATION_REQUIRED");
    const [first] = rows<{ id: string }>(`SELECT "id" FROM api_key_permissions WHERE "keyId" = ? AND "permission" = 'invitation-sent' ORDER BY "grantedAt" LIMIT 1`, key.id);
    write('UPDATE api_key_permissions SET "grantedAt" = ? WHERE "id" = ?', new Date(Date.now() - HOUR - 1_000).toISOString().replace("T", " ").replace("Z", ""), first!.id);
    expect((await invite(last)).status).toBe(201);
  }, 60_000);
});

describe("a server without a mail server", () => {
  it("[TC-PDMCP-517] makes no invitation for a key, and says why", async () => {
    const bare = await startLiveApi({ LOG_LEVEL: "error" });
    try {
      const { who } = await bare.signIn(LIVE_ADMIN);
      const its = keyDoors(bare, who);
      await its.ok(who, "PUT", "/account/settings", { organization: true });
      const made = await its.ok(who, "POST", "/api/auth/organization/create", { name: "Acme", slug: "acme" });
      await its.ok(who, "POST", "/api/auth/organization/set-active", { organizationId: made.id });
      await its.ok(who, "PUT", "/fleet/settings", { mcpUserTokens: true });
      const asking = await its.makeKey("admin");
      await its.give(asking, "organizations:invite");
      await bare.signIn("ann@example.com");
      for (const confirm of [false, true]) {
        expect((await its.rest(asking, "POST", INVITE, { email: "ann@example.com", confirm })).code).toBe("INVITE_MAIL_NOT_SET");
        expect((await its.tool(asking, "organization_invite", { email: "ann@example.com", confirm })).code).toBe("INVITE_MAIL_NOT_SET");
      }
      const db = new Database(bare.databaseFile, { readonly: true });
      try { expect(db.query('SELECT "id" FROM "invitation"').all()).toEqual([]); } finally { db.close(); }
      expect(bare.logs()).not.toContain("accept-invitation");
    } finally { await bare.stop(); }
  }, 60_000);
});
