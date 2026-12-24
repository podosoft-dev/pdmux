import { AppException } from "@podosoft/podokit-contracts";
import { assertCanManageFleet, isAdmin, type ScopedSession } from "./session-scope";

/**
 * Who may see, store, assign and withdraw host credentials: a person who may manage the fleet, signed in.
 *
 * ⚠ NO KEY, WHATEVER ITS TIER, AND NOT TO READ EITHER. A key that could hand a host a credential would turn one
 * leaked key into every value the scope keeps. MCP has no tool for them for the same reason.
 */
export function assertMayManageCredentials(session: ScopedSession): void {
  if (session.apiKey) throw new AppException("CREDENTIAL_PERSON_REQUIRED", "Host credentials need a signed-in person, not an API key", 403);
  assertCanManageFleet(session);
}

/**
 * Whether the one asking may hand a scope's credentials to a machine. Asked where a host gets a tag that carries one,
 * and where a host that receives one gets an enrollment code or an agent token: whoever holds the code is that host.
 *
 * ⚠ A CALLER THAT SAYS NOTHING IS `NOBODY`. A door added later refuses until somebody decides who stands at it.
 */
export interface CredentialGranter {
  mayGrant(organizationId: string): boolean;
}

export const NOBODY: CredentialGranter = { mayGrant: () => false };

/** Work that finishes what was judged when it was asked for: spending a code, installing a machine. */
export const JUDGED_EARLIER: CredentialGranter = { mayGrant: () => true };

/**
 * The signed-in person of a session, for their own scope and, as a fleet administrator, the organization they have
 * open. Any other scope is reached through a team share, which never covers credentials.
 */
export function granterOf(session: ScopedSession): CredentialGranter {
  const userId = session.user?.id;
  if (session.apiKey || !userId) return NOBODY;
  return {
    mayGrant: (organizationId) =>
      organizationId === `personal:${userId}` || (isAdmin(session) && organizationId === session.session?.activeOrganizationId),
  };
}

/** What `HostsService` asks about credentials. Late-bound, as its other hooks are; the desktop app sets none. */
export interface HostCredentialGate {
  /** Runs a write of hosts' tags or scope alone in these scopes, so what was judged is what is written. */
  writing<T>(organizationIds: readonly string[], work: () => Promise<T>): Promise<T>;
  /** Throws when these tags may not be put on this host (`null`: a new one). Inside `writing`. */
  judgeTags(organizationId: string, hostId: string | null, added: readonly string[], tags: readonly string[], granter: CredentialGranter): Promise<void>;
  /** Those of these tags that carry a credential in this scope. */
  carrying(organizationId: string, tags: readonly string[]): Promise<string[]>;
  /** The hosts or tags of a scope were written: bring the credentials' states in line. Never throws. Inside `writing`. */
  settled(organizationId: string): Promise<void>;
  /** Whether a host is assigned any credential, or, with `orHolds`, still has one to remove. */
  receives(organizationId: string, hostId: string, orHolds?: boolean): Promise<boolean>;
}

/**
 * Who may say which AI CLIs pdmux installs: the same person, because it puts a program on many hosts at once. Unlike a
 * credential, everybody who sees the hosts may read it, keys and MCP included; and a tag that carries an install is
 * anybody's to add, because all it brings is a verified file an administrator chose.
 */
export function assertMayManageAiClis(session: ScopedSession): void {
  if (session.apiKey) throw new AppException("AI_CLI_PERSON_REQUIRED", "Installing AI programs needs a signed-in person, not an API key", 403);
  assertCanManageFleet(session);
}
