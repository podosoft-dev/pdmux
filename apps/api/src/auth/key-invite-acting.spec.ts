import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { BetterAuthPlugin, User } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import type { ApiKeyIdentity } from "./api-key-policy";
import { actAsPerson, type ActingInvitation, type ActingPerson } from "./key-acting";
import { keyBoundaryPlugin } from "./key-boundary";
import { setInvitationRules, type InvitationRules } from "./key-invitations";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "./organization-test-auth";

/** The call of Better Auth that invites as a key's person, and accepting, against a real Better Auth on SQLite. */

const PATH = "/organization/invite-member";
let app: OrganizationTestAuth;
let ann: TestUser;
let ben: TestUser;
let annOrg: string;
let benOrg: string;
let nth = 0;
/** What a hook after the boundary's, as the audit log's is, sees of each answer. */
let seen: Array<{ userId: string | null; answer: Record<string, unknown> }> = [];

const watcher = (): BetterAuthPlugin => ({
  id: "watcher",
  hooks: {
    after: [{
      matcher: (ctx) => ctx.path === PATH,
      handler: createAuthMiddleware(async (ctx) => {
        seen.push({ userId: ctx.context.session?.user.id ?? null, answer: { ...(ctx.context.returned as Record<string, unknown>) } });
      }),
    }],
  },
});

function person(user: TestUser, organizationId: string): ActingPerson {
  const key: ApiKeyIdentity = { keyId: `key-of-${user.id}`, name: "deploy", userId: user.id, tier: "admin", scopes: [], organizationId };
  return { user: { id: user.id, email: user.email, name: user.email } as User, key, clientAddress: null };
}

function invitation(organizationId: string): ActingInvitation {
  nth += 1;
  return { id: `chosen${nth}`, email: `guest${nth}@example.com`, organizationId };
}

type Body = NonNullable<Parameters<OrganizationTestAuth["auth"]["api"]["createInvitation"]>[0]>["body"];
const bodyOf = ({ email, organizationId }: ActingInvitation): Body => ({ email, organizationId, role: "member" });
const invite = (wanted: ActingInvitation, more: Partial<Body> = {}) => (headers: Headers) => app.auth.api.createInvitation({ body: { ...bodyOf(wanted), ...more }, headers });
const act = (who: TestUser, wanted: ActingInvitation, more: Partial<Body> = {}): Promise<unknown> => actAsPerson(PATH, person(who, wanted.organizationId), invite(wanted, more), wanted);

async function status(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return "ok";
  } catch (error) {
    return (error as { statusCode?: unknown }).statusCode ?? String(error);
  }
}
const rows = (): Promise<Array<{ id: string; email: string; role: string; expiresAt: string }>> => app.sql`SELECT "id", "email", "role", "expiresAt" FROM "invitation" ORDER BY "id"`;

beforeAll(async () => {
  app = await startOrganizationAuth(() => ({ plugins: [keyBoundaryPlugin(), watcher()] }));
  ann = await app.user("ann");
  ben = await app.user("ben");
  annOrg = await app.organization(ann, "ann-org");
  benOrg = await app.organization(ben, "ben-org");
});
afterEach(() => { setInvitationRules(null); });
afterAll(async () => { await app.close(); });

describe("inviting through Better Auth as a key's person", () => {
  it("[TC-PDMCP-514] stores it under the id that was chosen, and neither the call nor a later hook sees that id", async () => {
    seen = [];
    const wanted = invitation(annOrg);
    const answer = await actAsPerson(PATH, person(ann, annOrg), invite(wanted), wanted);
    expect(answer).toMatchObject({ email: wanted.email, role: "member", status: "pending" });
    expect(JSON.stringify([answer, seen])).not.toContain(wanted.id);
    expect(seen).toMatchObject([{ userId: ann.id, answer: { email: wanted.email } }]);
    expect([wanted.stored, await wanted.mail]).toEqual([wanted.id, true]);
    expect((await rows()).map(({ id }) => id)).toContain(wanted.id);
    // A person's own answer keeps its id.
    const own = await app.auth.api.createInvitation({ body: bodyOf(invitation(annOrg)), headers: ann.sessions[0]! });
    expect(own?.id).toBeString();
  });

  it("[TC-PDMCP-516] refuses any other body than the invitation it was started for, and leaves what is there", async () => {
    const waiting = invitation(annOrg);
    await app.auth.api.createInvitation({ body: { ...bodyOf(waiting), role: "admin" }, headers: ann.sessions[0]! });
    const before = await rows();
    const team = await app.team(ann, annOrg, "Blue");
    const others: Partial<Body>[] = [{ role: "admin" }, { role: "owner" }, { role: ["member", "admin"] }, { resend: true }, { resend: false }, { teamId: team }, { email: "other@example.com" }, { organizationId: benOrg }];
    for (const more of others) {
      expect([more, await status(act(ann, invitation(annOrg), more))]).toEqual([more, "Error: This is not the invitation the call was started for"]);
    }
    expect(await status(act(ann, waiting, { resend: true }))).toContain("not the invitation");
    // Without an invitation nothing is started for one.
    const bare = invitation(annOrg);
    expect(await status(actAsPerson(PATH, person(ann, annOrg), invite(bare)))).toContain("not the invitation");
    // Better Auth's own answer for an address that waits.
    expect(await status(act(ann, { ...waiting, id: "again" }))).toBe(400);
    expect(await rows()).toEqual(before);
  });

  it("[TC-PDMCP-514] never mixes two people whose calls run at once, and judges each as themselves", async () => {
    seen = [];
    const all = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
      const [who, organizationId] = index % 2 === 0 ? [ann, annOrg] as const : [ben, benOrg] as const;
      const wanted = invitation(organizationId);
      await actAsPerson(PATH, person(who, organizationId), async (headers) => { await Bun.sleep(index % 5); return invite(wanted)(headers); }, wanted);
      return { who: who.id, wanted };
    }));
    for (const { who, wanted } of all) {
      expect(wanted.stored).toBe(wanted.id);
      expect(seen.find(({ answer }) => answer.email === wanted.email)).toMatchObject({ userId: who, answer: { organizationId: wanted.organizationId } });
    }
    // Ben has no role in Ann's organization.
    expect(await status(act(ben, invitation(annOrg)))).toBe(400);
  });

  it("[TC-PDMCP-514] is for one call of the one path, and never for a request", async () => {
    const before = (await rows()).length;
    const nested = invitation(annOrg);
    expect(await status(actAsPerson(PATH, person(ann, annOrg), (headers) => app.auth.api.createTeam({ body: { name: "x", organizationId: annOrg }, headers }), nested))).toBe(401);
    const byRequest = await actAsPerson(PATH, person(ann, annOrg), () => app.auth.handler(new Request(`http://localhost:5002/api/auth${PATH}`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:5002" }, body: JSON.stringify(bodyOf(nested)),
    })), nested);
    expect(byRequest.status).toBe(401);
    let unused: Promise<unknown> = Promise.resolve();
    await actAsPerson(PATH, person(ann, annOrg), async (headers) => { unused = Bun.sleep(5).then(() => status(invite(nested)(headers))); }, nested);
    expect(await unused).toBe(401);
    expect((await rows()).length).toBe(before);

    const wanted = invitation(annOrg);
    let late: Promise<unknown> = Promise.resolve();
    let finish = (): void => undefined;
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    const second = await actAsPerson(PATH, person(ann, annOrg), async (headers) => {
      late = ended.then(() => status(invite(invitation(annOrg))(headers)));
      await invite(wanted)(headers);
      return status(invite(invitation(annOrg))(headers));
    }, wanted);
    finish();
    expect([second, await late]).toEqual([401, 401]);
    expect((await rows()).length).toBe(before + 1);
  });
});

/** Rules that only answer whether an invitation may be accepted. */
const judging = (mayAccept: InvitationRules["mayAccept"]): void => setInvitationRules({ mayAccept, beforePersonInvites: async () => undefined });

describe("accepting", () => {
  it("[TC-PDMCP-518] asks about the invitation and the person first, and without anybody to ask lets nobody in", async () => {
    const cat = await app.user("cat");
    const made = await app.auth.api.createInvitation({ body: { email: cat.email, role: "member", organizationId: annOrg }, headers: ann.sessions[0]! });
    const id = String(made?.id);
    const accept = (): Promise<unknown> => status(app.auth.api.acceptInvitation({ body: { invitationId: id }, headers: cat.sessions[0]! }));
    const asked: string[][] = [];
    expect(await accept()).not.toBe("ok");
    judging(async (...given) => { asked.push(given); return false; });
    expect(await accept()).toBe(400);
    judging(async () => { throw new Error("the database went away"); });
    expect(await accept()).not.toBe("ok");
    expect((await app.sql<Array<{ status: string }>>`SELECT "status" FROM "invitation" WHERE "id" = ${id}`)[0]?.status).toBe("pending");
    judging(async () => true);
    expect(await accept()).toBe("ok");
    expect(asked).toEqual([[id, cat.id]]);
  });
});
