import type { ScopedSession } from "./session-scope";

/** Whether a user is a member of an organization now, read from the database. */
export type MemberCheck = (userId: string, organizationId: string) => Promise<boolean>;

/**
 * Takes an organization the user no longer belongs to out of their session, in place, so that every
 * scope read of that session from here on is their own (`personal:<userId>`). Returns whether it did.
 *
 * PodoKit clears the organization from the sessions of somebody who is removed. A session that still
 * names it (a cleanup that failed, a write that raced it) must not keep its rows open to them:
 * `resolveScopeId` trusts what the session says.
 */
export async function dropLostOrganization(session: ScopedSession | null, isMember: MemberCheck | undefined): Promise<boolean> {
  const organizationId = session?.session?.activeOrganizationId;
  const userId = session?.user?.id;
  if (!isMember || !session?.session || typeof organizationId !== "string" || organizationId === "") return false;
  if (typeof userId !== "string" || (await isMember(userId, organizationId))) return false;
  session.session.activeOrganizationId = null;
  return true;
}
