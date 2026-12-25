import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { User } from "better-auth";
import type { AuditEntry } from "../audit/audit-events";
import type { ApiKeyRecord } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import type { HeldPermission, KeyPermissionsService, PermissionKey } from "../key-permissions/key-permissions.service";
import type { SentInvitations } from "../key-permissions/sent-invitations";
import { startOrganizationAuth, type OrganizationTestAuth, type TestUser } from "../auth/organization-test-auth";
import { KeyInvitationsService, type KeyInvitationsDependencies, type NewInvitation } from "./key-invitations.service";
import type { KeyCaller } from "./key-teams.service";

/** What happens around the making of one invitation when something else fails or is slow. The doors are in `key-invitations.live.spec.ts`. */

let app: OrganizationTestAuth;
let owner: TestUser;
let guest: TestUser;
let organizationId: string;
let audits: AuditEntry[];
let held: HeldPermission[];
let marks: string[];
let record: ApiKeyRecord | null;
let nth = 0;

const HELD: HeldPermission = { id: "giving", name: "organizations:invite", expiresAt: new Date(Date.now() + 600_000) };
const KEY: PermissionKey = { keyId: "k1", name: "deploy", userId: "", tier: "admin" };

async function store({ id, email }: NewInvitation, storedId = id, mail: Promise<boolean> = Promise.resolve(true)): Promise<{ storedId: string; expiresAt: Date; mail: Promise<boolean> }> {
  const expiresAt = new Date(Date.now() + 48 * 3_600_000);
  await app.sql`INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId")
    VALUES (${storedId}, ${organizationId}, ${email}, 'member', 'pending', ${expiresAt.toISOString()}, ${new Date().toISOString()}, ${owner.id})`;
  return { storedId, expiresAt, mail };
}

function service(more: Partial<KeyInvitationsDependencies> = {}): KeyInvitationsService {
  return new KeyInvitationsService({
    sql: app.sql,
    flags: async () => ({ organization: true }),
    permissions: () => ({
      held: async () => held,
      require: async () => { if (!held[0]) throw new AppException("API_KEY_FORBIDDEN", "no", 403); return held[0]; },
    }) as unknown as Pick<KeyPermissionsService, "require" | "held">,
    sent: { add: async (id: string) => { marks.push(id); }, timesAfter: async () => [], find: async () => ({ keyId: "k1", givingId: "giving", forThem: true }) } as unknown as SentInvitations,
    keyOf: async () => KEY,
    keys: { keysOn: async () => true, find: async () => record },
    userOf: async (id) => ({ id, name: "Owner", email: owner.email }) as User,
    mailSet: async () => true,
    newId: () => { nth += 1; return `the-link-${nth}`; },
    createInvitation: (_person, wanted) => store(wanted),
    exclusively: (_organizationId, work) => work(),
    audit: async (entry) => { audits.push(entry); },
    ...more,
  });
}

const caller = (): KeyCaller => ({ key: { ...KEY, userId: owner.id }, organizationId, clientAddress: null });
const invite = (more: Partial<KeyInvitationsDependencies> = {}): Promise<unknown> => service(more).invite(caller(), { email: guest.email });
const states = async (): Promise<string[]> => (await app.sql<Array<{ status: string }>>`SELECT "status" FROM "invitation" ORDER BY "createdAt"`).map(({ status }) => status);
async function code(work: Promise<unknown>): Promise<string> {
  try { await work; return "ok"; } catch (error) { return error instanceof AppException ? error.code : String(error); }
}

beforeEach(async () => {
  app = await startOrganizationAuth();
  // Columns of the server's own sign-in tables that this small one lacks.
  await app.sql`ALTER TABLE "user" ADD COLUMN "signupApproved" INTEGER`;
  await app.sql`ALTER TABLE "user" ADD COLUMN "banned" INTEGER`;
  await app.sql`ALTER TABLE "user" ADD COLUMN "banExpires" TEXT`;
  owner = await app.user("owner");
  guest = await app.user("guest");
  organizationId = await app.organization(owner, "acme");
  audits = [];
  marks = [];
  held = [HELD];
  record = { id: KEY.keyId, referenceId: owner.id, name: KEY.name, permissions: { access: ["admin"] }, enabled: true, expiresAt: null };
});
afterEach(async () => { await app.close(); });

describe("making one invitation", () => {
  it("[TC-PDMCP-518] puts on record that a key makes it before there is one, and makes none when that fails", async () => {
    const before = { count: -1 };
    expect(await code(invite({ createInvitation: async (_person, wanted) => { before.count = marks.length; return store(wanted); } }))).toBe("ok");
    expect(before.count).toBe(1);
    await app.sql`DELETE FROM "invitation"`;
    const failing = { add: async () => { throw new Error("disk full"); }, timesAfter: async () => [] } as unknown as SentInvitations;
    expect(await code(invite({ sent: failing }))).toBe("INTERNAL_ERROR");
    expect(await states()).toEqual([]);
  });

  it("[TC-PDMCP-518] asks for the permission again once it is its turn", async () => {
    expect(await code(invite({ exclusively: async (_organizationId, work) => { held = []; return work(); } }))).toBe("API_KEY_FORBIDDEN");
    expect([await states(), marks]).toEqual([[], []]);
  });

  it("[TC-PDMCP-518] makes none with a key that was deleted while it waited for its turn", async () => {
    expect(await code(invite({ exclusively: async (_organizationId, work) => { record = null; return work(); } }))).toBe("UNAUTHORIZED");
    expect([await states(), marks]).toEqual([[], []]);
  });

  it("[TC-PDMCP-518] cancels one that was stored under another id than the one on record", async () => {
    expect(await code(invite({ createInvitation: (_person, wanted) => store(wanted, "somebody-elses-choice") }))).toBe("INTERNAL_ERROR");
    expect(await states()).toEqual(["canceled"]);
  });

  it("[TC-PDMCP-513] does not say that a slow mail was taken, and cancels the invitation when it fails later", async () => {
    let answer: (taken: boolean) => void = () => undefined;
    const mail = new Promise<boolean>((resolve) => { answer = resolve; });
    const made = await service({ mailAnswerMs: 5, createInvitation: (_person, wanted) => store(wanted, wanted.id, mail) }).invite(caller(), { email: guest.email });
    expect(made.mail).toBe("not-confirmed");
    expect(audits.at(-1)?.metadata).toMatchObject({ mail: "not-confirmed" });
    expect(await states()).toEqual(["pending"]);
    answer(false);
    for (let tries = 0; tries < 200 && (await states())[0] === "pending"; tries += 1) await Bun.sleep(5);
    expect(await states()).toEqual(["canceled"]);
    // And the audit log no longer ends with a mail nobody has answered for.
    for (let tries = 0; tries < 200 && audits.length < 2; tries += 1) await Bun.sleep(5);
    expect(audits.map(({ metadata }) => metadata?.mail)).toEqual(["not-confirmed", "failed"]);
    expect(audits[1]).toEqual({ ...audits[0]!, metadata: { ...audits[0]!.metadata, mail: "failed" } });
  });

  it("[TC-PDMCP-513] leaves one audit row when a slow mail is taken after all", async () => {
    let answer: (taken: boolean) => void = () => undefined;
    const mail = new Promise<boolean>((resolve) => { answer = resolve; });
    await service({ mailAnswerMs: 5, createInvitation: (_person, wanted) => store(wanted, wanted.id, mail) }).invite(caller(), { email: guest.email });
    answer(true);
    await Bun.sleep(30);
    expect([audits.map(({ metadata }) => metadata?.mail), await states()]).toEqual([["not-confirmed"], ["pending"]]);
  });

  it("[TC-PDMCP-513] leaves one cancelled row, and nothing that waits, for each of five mails that failed", async () => {
    for (let time = 0; time < 5; time += 1) expect(await code(invite({ createInvitation: (_person, wanted) => store(wanted, wanted.id, Promise.resolve(false)) }))).toBe("INVITE_MAIL_FAILED");
    expect(await states()).toEqual(Array.from({ length: 5 }, () => "canceled"));
    expect(audits.map(({ metadata }) => metadata?.mail)).toEqual(Array.from({ length: 5 }, () => "failed"));
  });
});

describe("whether an invitation of a key may still be accepted", () => {
  it("[TC-PDMCP-518] only with a key that is still good, and the very giving it was made with", async () => {
    expect(await service().mayAccept("any", guest.id)).toBe(true);
    expect(await service({ keyOf: async () => null }).mayAccept("any", guest.id)).toBe(false);
    held = [{ ...HELD, id: "given again" }];
    expect(await service().mayAccept("any", guest.id)).toBe(false);
    held = [];
    expect(await service().mayAccept("any", guest.id)).toBe(false);
    const nobodys = { find: async () => null } as unknown as SentInvitations;
    expect(await service({ sent: nobodys }).mayAccept("any", guest.id)).toBe(true);
  });
});
