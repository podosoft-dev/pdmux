import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { AT, keyDoors, type Json, type Key, type KeyDoors } from "./key-doors.fixture";

/**
 * What stays a person's whatever a key was allowed. The keys here hold every permission the server offers their tier, so
 * a permission added later is asked too. A change that opens one of these routes to keys has to take its row out.
 *
 * `teams:manage` opens none of them: a key with it makes a team and puts people in one at `/people/teams`
 * (`people/key-teams.live.spec.ts`), and the routes a person does the same at stay closed to it. So with
 * `organizations:invite`, which invites at `/people/invitations` (`people/key-invitations.live.spec.ts`).
 */

interface Ids { userId: string; organizationId: string; teamId: string; invitationId: string; memberId: string }
/** `status` is 403 unless said otherwise. */
interface Closed { what: string; method?: string; path: string; body?: (ids: Ids) => Json; status?: number }

/** REQ: role changes, passwords and other ways to sign in, deleting a user, acting as somebody else. */
const PERSON_ONLY: Closed[] = [
  { what: "change a role", path: "/api/auth/admin/set-role", body: ({ userId }) => ({ userId, role: "admin" }) },
  { what: "set another's password", path: "/api/auth/admin/set-user-password", body: ({ userId }) => ({ userId, newPassword: "Another-passw0rd!" }) },
  { what: "change the password", path: "/api/auth/change-password", body: () => ({ currentPassword: "x", newPassword: "Another-passw0rd!" }) },
  // A function of the server with no address of its own: nobody reaches it over HTTP.
  { what: "set a first password", path: "/api/auth/set-password", status: 404, body: () => ({ newPassword: "Another-passw0rd!" }) },
  { what: "delete the own account", path: "/api/auth/delete-user", body: () => ({}) },
  { what: "change the address", path: "/api/auth/change-email", body: () => ({ newEmail: "taken@example.com" }) },
  { what: "turn on a second factor", path: "/api/auth/two-factor/enable", body: () => ({ password: "x" }) },
  { what: "add a passkey", method: "GET", path: "/api/auth/passkey/generate-register-options" },
  { what: "link a sign-in provider", path: "/api/auth/link-social", body: () => ({ provider: "github" }) },
  { what: "unlink a sign-in provider", path: "/api/auth/unlink-account", body: () => ({ providerId: "credential" }) },
  { what: "read session tokens", method: "GET", path: "/api/auth/list-sessions" },
  { what: "end another's sessions", path: "/api/auth/admin/revoke-user-sessions", body: ({ userId }) => ({ userId }) },
  { what: "make an API key", path: "/account/api-keys", body: () => ({ name: "more", tier: "admin", scopes: [] }) },
  { what: "give itself a permission", path: AT, body: () => ({ keyId: "x", permissions: ["users:approve"], days: 90 }) },
  { what: "delete a user", path: "/api/auth/admin/remove-user", body: ({ userId }) => ({ userId }) },
  { what: "act as somebody else", path: "/api/auth/admin/impersonate-user", body: ({ userId }) => ({ userId }) },
];

/** What no permission of this design opens. */
const NOT_OPENED: Closed[] = [
  { what: "invite somebody", path: "/api/auth/organization/invite-member", body: ({ organizationId }) => ({ organizationId, email: "first@example.com", role: "member" }) },
  { what: "accept an invitation", path: "/api/auth/organization/accept-invitation", body: ({ invitationId }) => ({ invitationId }) },
  { what: "make a team", path: "/api/auth/organization/create-team", body: ({ organizationId }) => ({ organizationId, name: "More" }) },
  { what: "put somebody in a team", path: "/account/team-member", body: ({ organizationId, teamId, userId }) => ({ organizationId, teamId, userId }) },
  { what: "cancel an invitation", path: "/api/auth/organization/cancel-invitation", body: ({ invitationId }) => ({ invitationId }) },
  { what: "send an invitation again", path: "/api/auth/organization/invite-member", body: ({ organizationId }) => ({ organizationId, email: "asked@example.com", role: "member", resend: true }) },
  { what: "take somebody out of an organization", path: "/api/auth/organization/remove-member", body: ({ organizationId, memberId }) => ({ organizationId, memberIdOrEmail: memberId }) },
  { what: "change a member's role", path: "/api/auth/organization/update-member-role", body: ({ organizationId, memberId }) => ({ organizationId, memberId, role: "admin" }) },
  { what: "make an organization", path: "/api/auth/organization/create", body: () => ({ name: "More", slug: "more" }) },
  { what: "rename an organization", path: "/api/auth/organization/update", body: ({ organizationId }) => ({ organizationId, data: { name: "Other" } }) },
  { what: "delete an organization", path: "/api/auth/organization/delete", body: ({ organizationId }) => ({ organizationId }) },
  { what: "put a member in without an invitation", path: "/account/org-member", body: ({ organizationId, userId }) => ({ organizationId, userId, role: "member" }) },
  { what: "make a user", path: "/api/auth/admin/create-user", body: () => ({ email: "made@example.com", password: "Another-passw0rd!", name: "Made" }) },
  { what: "ban a user", path: "/api/auth/admin/ban-user", body: ({ userId }) => ({ userId }) },
  { what: "lift a ban", path: "/api/auth/admin/unban-user", body: ({ userId }) => ({ userId }) },
  { what: "change a name or address", path: "/api/auth/admin/update-user", body: ({ userId }) => ({ userId, data: { name: "Other", email: "other@example.com" } }) },
  { what: "rename a team", path: "/api/auth/organization/update-team", body: ({ teamId, organizationId }) => ({ teamId, data: { name: "Other", organizationId } }) },
  { what: "delete a team", path: "/api/auth/organization/remove-team", body: ({ teamId, organizationId }) => ({ teamId, organizationId }) },
  { what: "name a team manager", path: "/account/team-manager", body: ({ teamId, organizationId, userId }) => ({ organizationId, teamId, userId, manager: true }) },
];

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let ids: Ids;
/** A key with every permission, and one with none: made outside any organization, and in one. */
let keys: { where: string; all: Key; none: Key }[];

async function auth(path: string, body: unknown): Promise<Json> {
  const response = await fetch(`http://127.0.0.1:${api.port}/api/auth${path}`, { method: "POST", headers: { origin: LIVE_PAGE, "content-type": "application/json", ...owner }, body: JSON.stringify(body) });
  expect([path, response.status]).toEqual([path, 200]);
  return (await response.json()) as Json;
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/account/settings", { teams: true });
  const userId = (await api.signIn("member@example.com")).id;
  const organizationId = String((await auth("/organization/create", { name: "Acme", slug: "acme" })).id);
  await auth("/organization/set-active", { organizationId });
  const added = await doors.ok(owner, "POST", "/account/org-member", { organizationId, userId, role: "member" });
  const teamId = String((await auth("/organization/create-team", { name: "Blue team", organizationId })).id);
  const invitationId = String((await auth("/organization/invite-member", { organizationId, email: "asked@example.com", role: "member" })).id);
  ids = { userId, organizationId, teamId, invitationId, memberId: String(added.id ?? userId) };

  const open = (await doors.ok(owner, "GET", AT)).permissions as { name: string }[];
  expect(open.map(({ name }) => name)).toContain("teams:manage");
  const pair = async (where: string): Promise<{ where: string; all: Key; none: Key }> => {
    const all = await doors.makeKey("admin");
    await doors.give(all, ...open.map(({ name }) => name));
    return { where, all, none: await doors.makeKey("admin") };
  };
  const inside = await pair("in an organization");
  await auth("/organization/set-active", { organizationId: null });
  keys = [await pair("outside any organization"), inside];
}, 60_000);
afterAll(async () => { await api?.stop(); });

/** Everything those requests could change, as the database has it. */
function state(): unknown {
  const db = new Database(api.databaseFile, { readonly: true });
  try {
    const whole = ["user", "account", "session", "passkey", "twoFactor", "member", "organization", "team", "teamMember", "invitation", "api_key_permissions"].map((table) =>
      [table, db.query(`SELECT * FROM "${table}" ORDER BY "id"`).all()]);
    // A key's row counts its own requests, so only what somebody could change on it.
    return [...whole, ["apikey", db.query(`SELECT "id", "name", "enabled", "referenceId", "permissions", "metadata", "expiresAt" FROM "apikey" ORDER BY "id"`).all()]];
  } finally { db.close(); }
}

async function ask(key: Key, { method = "POST", path, body }: Closed): Promise<{ status: number; code: string | null }> {
  const { status, code } = await api.ask(key.who, method, path, body?.(ids));
  return { status, code };
}

describe("a key with every permission", () => {
  it("[TC-PDMCP-520] is refused what only a person does", async () => {
    const before = state();
    for (const { where, all } of keys) {
      for (const closed of PERSON_ONLY) {
        const { status } = await ask(all, closed);
        expect([where, closed.what, status]).toEqual([where, closed.what, closed.status ?? 403]);
      }
    }
    expect(state()).toEqual(before);
  });

  it("[TC-PDMCP-521] is refused what no permission opens, and /api/auth/* answers it as it answers a key without any", async () => {
    const before = state();
    for (const { where, all, none } of keys) {
      for (const closed of NOT_OPENED) {
        const said = await ask(all, closed);
        expect([where, closed.what, said.status]).toEqual([where, closed.what, closed.status ?? 403]);
      }
      for (const closed of [...PERSON_ONLY, ...NOT_OPENED].filter(({ path }) => path.startsWith("/api/auth/"))) {
        expect([where, closed.what, await ask(all, closed)]).toEqual([where, closed.what, await ask(none, closed)]);
      }
    }
    expect(state()).toEqual(before);
  });
});
