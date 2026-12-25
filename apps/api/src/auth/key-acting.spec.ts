import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { BetterAuthPlugin, User } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import type { ApiKeyIdentity } from "./api-key-policy";
import { actAsPerson, type ActingPath, type ActingPerson } from "./key-acting";
import { keyBoundaryPlugin } from "./key-boundary";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "./organization-test-auth";

/** The call of Better Auth as a key's person, against a real Better Auth with organizations on SQLite. */

const PATH = "/organization/create-team";
let app: OrganizationTestAuth;
let ann: TestUser;
let ben: TestUser;
let annOrg: string;
let benOrg: string;
/** Who Better Auth took each new team for. */
let seen: Array<{ name: string; userId: string | null; key: unknown }> = [];

const watcher = (): BetterAuthPlugin => ({
  id: "watcher",
  hooks: {
    after: [{
      matcher: (ctx) => ctx.path === PATH,
      handler: createAuthMiddleware(async (ctx) => {
        const session = ctx.context.session as { user: { id: string }; session: Record<string, unknown> } | null;
        seen.push({ name: String((ctx.body as { name: string }).name), userId: session?.user.id ?? null, key: session?.session.apiKey ?? null });
      }),
    }],
  },
});

function person(user: TestUser, organizationId: string): ActingPerson {
  const key: ApiKeyIdentity = { keyId: `key-of-${user.id}`, name: "deploy", userId: user.id, tier: "admin", scopes: [], organizationId };
  return { user: { id: user.id, email: user.email, name: user.email } as User, key, clientAddress: null };
}

const create = (name: string, organizationId: string) => (headers: Headers) => app.auth.api.createTeam({ body: { name, organizationId }, headers });

async function status(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
    return "ok";
  } catch (error) {
    return (error as { statusCode?: unknown }).statusCode ?? String(error);
  }
}

async function count(table: "session" | "team"): Promise<number> {
  const [row] = await app.sql.unsafe<Array<{ n: number }>>(`SELECT count(*) AS n FROM "${table}"`);
  return Number(row?.n);
}

beforeAll(async () => {
  app = await startOrganizationAuth(() => ({ plugins: [keyBoundaryPlugin(), watcher()] }));
  ann = await app.user("ann");
  ben = await app.user("ben");
  annOrg = await app.organization(ann, "ann-org");
  benOrg = await app.organization(ben, "ben-org");
});
afterAll(async () => { await app.close(); });

describe("a call of Better Auth as a key's person", () => {
  it("[TC-PDMCP-510] makes the team as that person, with no login session and no cookie", async () => {
    seen = [];
    const before = await count("session");
    const { headers, response } = await actAsPerson(PATH, person(ann, annOrg), (given) =>
      app.auth.api.createTeam({ body: { name: "Blue", organizationId: annOrg }, headers: given, returnHeaders: true }));
    expect(response).toMatchObject({ name: "Blue", organizationId: annOrg });
    expect(headers.getSetCookie()).toEqual([]);
    expect(JSON.stringify(response)).not.toMatch(/token|cookie|session/i);
    expect(await count("session")).toBe(before);
    expect(seen).toEqual([{ name: "Blue", userId: ann.id, key: { id: `key-of-${ann.id}`, name: "deploy", tier: "admin", scopes: [] } }]);
  });

  it("[TC-PDMCP-510] never mixes two people whose calls run at once", async () => {
    seen = [];
    const calls = Array.from({ length: 20 }, (_, index) => {
      const [who, organizationId] = index % 2 === 0 ? [ann, annOrg] as const : [ben, benOrg] as const;
      return actAsPerson(PATH, person(who, organizationId), async (headers) => {
        await Bun.sleep(index % 5);
        return create(`${who.email} ${index}`, organizationId)(headers);
      });
    });
    await Promise.all(calls);
    expect(seen).toHaveLength(20);
    for (const { name, userId } of seen) expect(name).toStartWith(userId === ann.id ? ann.email : ben.email);
    // And each is judged as themselves: Ben has no role in Ann's organization.
    const [own, other] = await Promise.all([
      status(actAsPerson(PATH, person(ann, annOrg), create("one more", annOrg))),
      status(actAsPerson(PATH, person(ben, annOrg), create("not his", annOrg))),
    ]);
    expect([own, other]).toEqual(["ok", 403]);
  });

  it("[TC-PDMCP-510] is for one call of the one path, and never for a request", async () => {
    const teams = await count("team");
    // Another function of Better Auth, inside the call.
    expect(await status(actAsPerson(PATH, person(ann, annOrg), (headers) =>
      app.auth.api.createInvitation({ body: { email: "new@example.com", role: "member", organizationId: annOrg }, headers })))).toBe(401);
    expect(await status(actAsPerson(PATH, person(ann, annOrg), (headers) =>
      app.auth.api.updateTeam({ body: { teamId: "any", data: { name: "x" } }, headers })))).toBe(401);
    // An HTTP request that is answered inside the call: it has to say itself who is asking.
    const answer = await actAsPerson(PATH, person(ann, annOrg), () => app.auth.handler(new Request(`http://localhost:5002/api/auth${PATH}`, {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:5002" }, body: JSON.stringify({ name: "by request", organizationId: annOrg }),
    })));
    expect(answer.status).toBe(401);
    expect(await count("team")).toBe(teams);

    // A second call of the same path, and one that work left behind makes after the end.
    let late: Promise<unknown> = Promise.resolve();
    let finish = (): void => undefined;
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    const outcome = await actAsPerson(PATH, person(ann, annOrg), async (headers) => {
      late = ended.then(() => status(create("late", annOrg)(headers)));
      await create("first", annOrg)(headers);
      return status(create("second", annOrg)(headers));
    });
    finish();
    expect([outcome, await late]).toEqual([401, 401]);
    // Work left behind by a call that never came to Better Auth has the person still unused.
    let unused: Promise<unknown> = Promise.resolve();
    await actAsPerson(PATH, person(ann, annOrg), async (headers) => { unused = Bun.sleep(5).then(() => status(create("unused", annOrg)(headers))); });
    expect(await unused).toBe(401);
    expect(await count("team")).toBe(teams + 1);
  });

  it("[TC-PDMCP-510] stops before Better Auth without a person, with another one's key, and for a path that is not listed", async () => {
    let called = 0;
    const call = async (): Promise<void> => { called += 1; };
    const whole = person(ann, annOrg);
    const { user, ...nobody } = whole;
    expect(await status(actAsPerson(PATH, nobody as ActingPerson, call))).toBe(401);
    expect(await status(actAsPerson(PATH, { ...whole, user: { ...user, id: "" } }, call))).toBe(401);
    expect(await status(actAsPerson(PATH, { ...whole, user: person(ben, benOrg).user }, call))).toBe(401);
    expect(await status(actAsPerson("/organization/delete" as ActingPath, whole, call))).toContain("Nothing may be done");
    expect(called).toBe(0);
    // Why that matters: Better Auth makes a team for anybody when it gets neither a session nor headers.
    expect((await app.auth.api.createTeam({ body: { name: "unchecked", organizationId: annOrg } })).name).toBe("unchecked");
  });
});
