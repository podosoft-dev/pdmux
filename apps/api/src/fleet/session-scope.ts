import { AppException } from "@podosoft/podokit-contracts";

/**
 * The parts of a session these helpers read.
 *
 * Structural rather than a framework session type so the same rule serves both an
 * HTTP request and the WebSocket upgrade path (where the session is resolved before
 * the socket is accepted). One scope
 * resolver, two entry points — the alternative is a second copy that drifts.
 */
export interface ScopedSession {
  user?: { id?: string | null; name?: string | null; email?: string | null; role?: string | string[] | null } | null;
  session?: { activeOrganizationId?: string | null; clientApp?: string | null } | null;
  /** Set when an API key stands behind the session. */
  apiKey?: { keyId: string; name?: string | null; tier: "read" | "write" | "admin" } | null;
}

/**
 * Every fleet row (host, service, token, repo, metric) is filed under exactly one
 * scope id.
 *
 * WHY A SYNTHETIC FALLBACK: better-auth sets `activeOrganizationId` only once a
 * user actually belongs to (and has selected) an organization, but a self-hosted
 * install very often runs with one person and no organization at all. Filing those
 * rows under `personal:<userId>` keeps a single scoping rule — a row always has a
 * non-null owner and every query filters on it — instead of a nullable column
 * whose `WHERE organizationId IS NULL` branch is the classic way rows leak between
 * tenants.
 */
export function resolveScopeId(session: ScopedSession): string {
  const orgId = session.session?.activeOrganizationId;
  if (typeof orgId === "string" && orgId.length > 0) return orgId;
  const userId = session.user?.id;
  if (typeof userId === "string" && userId.length > 0) return `personal:${userId}`;
  // A session without a user cannot happen behind AuthGuard; failing closed here
  // means a future code path that forgets the guard cannot read another tenant.
  throw new AppException("FLEET_SCOPE_REQUIRED", "No organization scope for this session", 403);
}

/** App-level admin (the `admin` role from auth/permissions.ts), not an org role. */
export function isAdmin(session: ScopedSession): boolean {
  const role = session.user?.role;
  const roles = Array.isArray(role) ? role : (role ?? "").split(",").map((r: string) => r.trim());
  return roles.includes("admin");
}

/**
 * True when this session's scope is the user's own — no organization selected, so
 * `resolveScopeId` returns `personal:<userId>` and every row it reaches was filed
 * there by this same user.
 *
 * ⚠ REQUIRES A USER, and not as a formality. Without that check a session carrying
 * neither a user nor an organization reads as "personal" — the exact shape of a
 * request that got past the auth guard — and `assertCanManageFleet` below would
 * grant it write access to a scope nobody owns. `resolveScopeId` fails closed on the
 * same input for the same reason.
 */
export function isPersonalScope(session: ScopedSession): boolean {
  const userId = session.user?.id;
  if (typeof userId !== "string" || userId.length === 0) return false;
  const orgId = session.session?.activeOrganizationId;
  return !(typeof orgId === "string" && orgId.length > 0);
}

/**
 * Who may change the fleet.
 *
 * An ORGANIZATION's fleet is shared, so changing it stays an administrator's job:
 * a member who renames a host or revokes a token changes it for colleagues who are
 * working on those machines right now.
 *
 * A PERSONAL scope has exactly one member. Requiring an administrator there did not
 * protect anyone — it meant a plain user could not register their own laptop at all,
 * and the fleet they were refused write access to was their own and empty. The scope
 * id IS the owner (`personal:<userId>`), so no ownership column is needed to say
 * whose machine it is.
 *
 * Reads are unchanged and were never admin-gated; so is the scope filter, which is
 * what keeps one person's machines out of everyone else's list.
 */
export function assertCanManageFleet(session: ScopedSession): void {
  assertMayReadFleetSetup(session);
  if (!canManageFleet(session)) throw keyTierRefused("Changing the fleet needs an admin API key.");
}

/**
 * `assertCanManageFleet` as a question.
 *
 * ⚠ A KEY ACTS WITH ITS OWN TIER, NOT WITH EVERYTHING ITS PERSON MAY DO. The key page calls the
 * write tier "what you can do, except administration", and MCP has always read it so
 * (`fleet-gateway.ts`). It holds in a personal scope too: the key is not the person there either.
 */
export function canManageFleet(session: ScopedSession): boolean {
  return (isAdmin(session) || isPersonalScope(session)) && (!session.apiKey || session.apiKey.tier === "admin");
}

/**
 * The five changes of a host that MCP gives the operate tier (`host_create`, `host_update`,
 * `host_install_command`, `host_agent_update`): connecting a machine and keeping it up to date.
 * The person must be allowed to manage the fleet, and a key needs the write tier or admin.
 */
export function assertCanOperateFleet(session: ScopedSession): void {
  assertMayReadFleetSetup(session);
  if (session.apiKey?.tier === "read") throw keyTierRefused("Connecting or updating a host needs a write API key.");
}

/**
 * Reads of the fleet's setup (token names, code states, a VM provider's catalogue): the person's
 * right alone. They hold no secret, so a key of any tier reads what its person may read.
 */
export function assertMayReadFleetSetup(session: ScopedSession): void {
  if (isAdmin(session) || isPersonalScope(session)) return;
  throw new AppException("FLEET_ADMIN_REQUIRED", "Fleet administrator access is required", 403);
}

function keyTierRefused(message: string): AppException {
  return new AppException("API_KEY_FORBIDDEN", message, 403, { reason: "admin-tier" });
}

/**
 * Who may power a host's machine on, off, to sleep or through a restart.
 *
 * ⚠ WIDER THAN `assertCanManageFleet`, ON PURPOSE (2026-10-19 decision). Starting the machine
 * a member is about to work on, or putting it to sleep when they are done, is the everyday use
 * of a VM provider — making it an administrator's job would make the feature useless to the
 * people it is for. Changing what the fleet IS (connecting a provider, creating or deleting a
 * machine) stays with administrators, and so do the forced power changes that can lose unsaved
 * work: those go through `assertCanManageFleet` at the route.
 */
export function assertCanOperateHostPower(session: ScopedSession): void {
  resolveScopeId(session);
}

/**
 * The strongest MCP token this session may mint.
 *
 * ⚠ IT IS `assertCanManageFleet` EXPRESSED AS A CEILING, NOT A SECOND RULE. A fleet
 * token is a credential that acts as this person later and without a browser, so the
 * question "may they grant it the power to change the fleet" has to have the same
 * answer as "may they change the fleet". Writing the condition out a second time is
 * how the two come to disagree, and the disagreement would be a privilege-escalation
 * path: a member of an organization who cannot rename a host in the dashboard would
 * otherwise mint a token that can.
 *
 * A member who is not an administrator still gets a read-only token, which is the
 * useful part for them — "which of my machines is offline" needs no authority at all.
 */
export function mcpCeilingFor(session: ScopedSession): "read" | "admin" {
  if (isAdmin(session)) return "admin";
  if (isPersonalScope(session)) return "admin";
  return "read";
}
