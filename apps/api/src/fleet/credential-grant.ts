import { createHash } from "node:crypto";
import { canonical } from "@pdmux/desktop-protocol";
import { AppException } from "@podosoft/podokit-contracts";
import type { HeldPermission, KeyPermission, KeyPermissionsService, PermissionRefusal } from "../key-permissions/key-permissions.service";
import { assertCanManageFleet, isAdmin, resolveScopeId, type ScopedSession } from "./session-scope";

/** How a key without `hosts:credentials` is refused, over REST and MCP alike. */
export const CREDENTIALS_NEED_PERSON: PermissionRefusal = { code: "CREDENTIAL_PERSON_REQUIRED", message: "Host credentials need a signed-in person, not an API key", status: 403 };

/**
 * Who may see, assign and withdraw host credentials: a person who may manage the fleet, signed in, or a key of theirs
 * with `hosts:credentials`.
 *
 * ⚠ NO OTHER KEY, WHATEVER ITS TIER, AND NOT TO READ EITHER. A key that can hand a host a credential turns one leaked
 * key into every value the scope keeps. ⚠ AND NO KEY AT ALL STORES A VALUE (`assertNoValueFromKey`).
 */
export async function assertMayManageCredentials(session: ScopedSession, permissions: Pick<KeyPermissionsService, "require">): Promise<HeldPermission | null> {
  const used = await personOrPermission(session, permissions, "hosts:credentials", CREDENTIALS_NEED_PERSON);
  assertCanManageFleet(session);
  return used;
}

/** Storing a value, new or in place of another, is a signed-in person's, whatever the key was given. */
export function assertNoValueFromKey(session: ScopedSession, gives: boolean): void {
  if (session.apiKey && gives) {
    throw new AppException("CREDENTIAL_VALUE_PERSON_REQUIRED", "A signed-in person stores or replaces the value of a credential, never an API key, whatever its permissions. Nothing was changed", 403);
  }
}

/**
 * Whether the one asking may hand a scope's credentials to a machine. Asked where a host gets a tag that carries one,
 * and where a host that receives one gets an enrollment code or an agent token: whoever holds the code is that host.
 *
 * ⚠ A CALLER THAT SAYS NOTHING IS `NOBODY`. A door added later refuses until somebody decides who stands at it.
 */
export interface CredentialGranter {
  /** A person's own right. ⚠ FALSE FOR EVERY KEY: what only a person may do, such as confirming a VM provider, asks this alone. */
  mayGrant(organizationId: string): boolean;
  /** How a key gets past the refusal instead: it throws, or notes the permission in `used`. */
  permit?(organizationId: string, refusal: PermissionRefusal): Promise<void>;
  /** The permission that `permit` found, for the audit row; null while none was needed. */
  readonly used?: HeldPermission | null;
  /**
   * Told what a write is about to change, in the same turn as the write, also when that is nothing. Throws to stop it.
   * `now` is what the write starts from: the present targets of the credential, or the present tags of the host.
   */
  shown?(effects: readonly CredentialEffect[], now: unknown): void;
}

/**
 * What a change does with one credential on one host. `clashes`: another one for the same place is in its way.
 * `replaces`: it may now overwrite a file that is there. `again`: it is sent once more. `hostId` is null for a host that
 * is still to be made.
 */
export interface CredentialEffect {
  change: "receives" | "loses" | "clashes" | "replaces" | "again";
  hostId: string | null;
  label: string;
  credentialId: string;
  name: string;
}

export const NOBODY: CredentialGranter = { mayGrant: () => false };

/** Work that finishes what was judged when it was asked for: spending a code, installing a machine. */
export const JUDGED_EARLIER: CredentialGranter = { mayGrant: () => true };

/**
 * The signed-in person of a session, for their own scope and, as a fleet administrator, the organization they have
 * open. Any other scope is reached through a team share, which never covers credentials.
 *
 * With `permissions`, a key of that person grants when it has `hosts:credentials`; without, no key does. ⚠ ONLY IN THE
 * SCOPE IT WAS MADE IN: a key of an organization is not one for its person's own machines, nor the other way round.
 */
export function granterOf(session: ScopedSession, permissions?: Pick<KeyPermissionsService, "require">): CredentialGranter {
  const userId = session.user?.id;
  if (!userId) return NOBODY;
  const theirs = (organizationId: string): boolean =>
    organizationId === `personal:${userId}` || (isAdmin(session) && organizationId === session.session?.activeOrganizationId);
  if (!session.apiKey) return { mayGrant: theirs };
  if (!permissions) return NOBODY;
  const granter: CredentialGranter & { used: HeldPermission | null } = {
    mayGrant: () => false,
    used: null,
    permit: async (organizationId, refusal) => {
      // ⚠ NOTHING ABOUT THE OTHER SCOPE IS TOLD, its tags included, and no permission would help.
      if (organizationId !== resolveScopeId(session)) throw new AppException(refusal.code, "An API key handles credentials only in the scope it was made in", 403);
      const used = await personOrPermission(session, permissions, "hosts:credentials", refusal);
      if (!theirs(organizationId)) throw new AppException(refusal.code, refusal.message, refusal.status, refusal.details);
      granter.used = used;
    },
  };
  return granter;
}

/** Passes, or throws `refusal`: with the name of the missing permission where a key asked. */
export async function assertGrants(granter: CredentialGranter, organizationId: string, refusal: PermissionRefusal): Promise<void> {
  if (granter.mayGrant(organizationId)) return;
  if (!granter.permit) throw new AppException(refusal.code, refusal.message, refusal.status, refusal.details);
  await granter.permit(organizationId, refusal);
}

/**
 * What a tool showed before it asked for `confirm`, as one word: the same only for the same tool with the same arguments,
 * from the same state (`now`), moving the same credentials on the same hosts. Names are left out of what moves, for a
 * host may be renamed meanwhile.
 */
export function planKey(tool: string, args: object, effects: readonly CredentialEffect[], now: unknown): string {
  const moves = effects.map(({ change, hostId, credentialId }) => `${change} ${hostId ?? "new"} ${credentialId}`).sort();
  // Through JSON first: an argument that is left out and one that is undefined are the same.
  return createHash("sha256").update(canonical(JSON.parse(JSON.stringify({ tool, args, now, moves })))).digest("hex").slice(0, 32);
}

/** What `HostsService` asks about credentials. Late-bound, as its other hooks are; the desktop app sets none. */
export interface HostCredentialGate {
  /** Runs a write of hosts' tags or scope alone in these scopes, so what was judged is what is written. */
  writing<T>(organizationIds: readonly string[], work: () => Promise<T>): Promise<T>;
  /** Throws when these tags may not be put on this host (`null`: a new one); else tells `granter.shown` what they change. Inside `writing`. */
  judgeTags(organizationId: string, hostId: string | null, added: readonly string[], tags: readonly string[], granter: CredentialGranter): Promise<void>;
  /** Those of these tags that carry a credential in this scope. */
  carrying(organizationId: string, tags: readonly string[]): Promise<string[]>;
  /** The hosts or tags of a scope were written: bring the credentials' states in line. Never throws. Inside `writing`. */
  settled(organizationId: string): Promise<void>;
  /** Whether a host is assigned any credential, or, with `orHolds`, still has one to remove. */
  receives(organizationId: string, hostId: string, orHolds?: boolean): Promise<boolean>;
  /** For a code or a token of a host that receives any: throws when it may not get them from a key; else tells `granter.shown` what whoever is this host receives. */
  judgeHandOut(organizationId: string, hostId: string, granter: CredentialGranter): Promise<void>;
}

/** Null for a person. For a key, the permission that lets it past the refusal of keys; which one it lacks is in the refusal. */
async function personOrPermission(
  session: ScopedSession, permissions: Pick<KeyPermissionsService, "require">, permission: KeyPermission, refusal: PermissionRefusal,
): Promise<HeldPermission | null> {
  const { apiKey, user } = session;
  if (!apiKey) return null;
  return permissions.require({ keyId: apiKey.keyId, name: apiKey.name ?? null, userId: user?.id ?? "", tier: apiKey.tier }, permission, refusal);
}

/** Who asks for a sign-in: a person, or a key of theirs and the permission it used. */
export interface SignInCaller {
  userId: string;
  key: { id: string; name: string | null; used: HeldPermission } | null;
}

/** How a key without `hosts:ai-sign-in` is refused, over REST and MCP alike. */
export const SIGN_IN_NEEDS_PERSON: PermissionRefusal = { code: "CREDENTIAL_PERSON_REQUIRED", message: "Signing a host in needs a signed-in person, not an API key", status: 403 };

/**
 * Who may sign a host's CLIs in: the person who may manage its credentials, because it is as good as giving it one, or a
 * key of theirs with `hosts:ai-sign-in`. What a key then reaches is judged by `DeviceSignIns`.
 */
export async function assertMayManageSignIns(session: ScopedSession, permissions: Pick<KeyPermissionsService, "require">): Promise<SignInCaller> {
  const used = await personOrPermission(session, permissions, "hosts:ai-sign-in", SIGN_IN_NEEDS_PERSON);
  assertCanManageFleet(session);
  const { apiKey, user } = session;
  return { userId: user?.id ?? "", key: apiKey && used ? { id: apiKey.keyId, name: apiKey.name ?? null, used } : null };
}

/** How a key without `hosts:ai-cli` is refused, over REST and MCP alike. */
export const AI_CLI_NEEDS_PERSON: PermissionRefusal = { code: "AI_CLI_PERSON_REQUIRED", message: "Installing AI programs needs a signed-in person, not an API key", status: 403 };

/**
 * Who may say which AI CLIs pdmux installs: the same person, because it puts a program on many hosts at once, or a key
 * of theirs with `hosts:ai-cli`. Unlike a credential, everybody who sees the hosts may read it, keys and MCP included; and
 * a tag that carries an install is anybody's to add, because all it brings is a verified file an administrator chose.
 */
export async function assertMayManageAiClis(session: ScopedSession, permissions: Pick<KeyPermissionsService, "require">): Promise<HeldPermission | null> {
  const used = await personOrPermission(session, permissions, "hosts:ai-cli", AI_CLI_NEEDS_PERSON);
  assertCanManageFleet(session);
  return used;
}
