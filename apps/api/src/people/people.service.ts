import { API_KEY_FORBIDDEN } from "@podosoft/podokit-contracts";
import { z } from "zod";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { recordAudit } from "../common/audit-text";
import { assertStorable } from "../common/text-cut";
import { resolveScopeId } from "../fleet/session-scope";
import { permissionAudit, type HeldPermission, type KeyPermissionsService } from "../key-permissions/key-permissions.service";

/**
 * What an API key with an extra permission may do about people: approving a sign-up that waits (`users:approve`).
 * REST and MCP call this one service. A person does it on the admin Users page, and is not served here.
 *
 * ⚠ THE ONLY FIELD IT WRITES IS `signupApproved`. Better Auth's `adminUpdateUser` also changes roles, addresses and bans,
 * and needs a session a key does not have, so the change is one conditional update through Better Auth's adapter.
 */

/** A row of Better Auth's `user` table, as its adapter returns it. */
interface UserRecord {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  role?: string | null;
  banned?: boolean | null;
  signupApproved?: boolean | null;
  createdAt: Date | string;
}

type Where = { field: string; value: string | boolean | null }[];

/** The two calls of Better Auth's adapter the approval makes. */
export interface UserStore {
  findOne(query: { model: "user"; where: Where }): Promise<unknown>;
  /** Answers how many rows it changed. */
  updateMany(query: { model: "user"; where: Where; update: { signupApproved: true } }): Promise<number>;
}

export interface PeopleDependencies {
  users: () => Promise<UserStore>;
  permissions: () => Pick<KeyPermissionsService, "require"> | undefined;
}

export interface SignUpApproval {
  userId: string;
  name: string;
  email: string;
  emailVerified: boolean;
  createdAt: string;
  /** False: nothing was changed, this is who `confirm: true` would approve. */
  approved: boolean;
}

/** ⚠ STRICT: a field this does not know is refused, so nothing else of a user can come in through the body. */
const APPROVE_INPUT = z.strictObject({ userId: z.string().min(1).max(128), confirm: z.boolean().optional() });

const NEEDS_PERMISSION = { code: API_KEY_FORBIDDEN, message: "This API key may not approve sign-ups", status: 403 };

const notPending = (): AppException => new AppException("USER_NOT_PENDING", "This account is not waiting for approval", 409);

function assertApprovable(user: UserRecord | null): asserts user is UserRecord {
  if (!user) throw new AppException("USER_NOT_FOUND", "There is no user with this id", 404);
  if (user.signupApproved !== false) throw notPending();
  if (user.role !== "user" || user.banned === true) {
    throw new AppException("USER_APPROVAL_PERSON_ONLY", "This account has another role or is banned: a person decides about it on the admin Users page", 409);
  }
}

interface Asking {
  userId: string;
  keyId: string;
  keyName: string | null;
  used: HeldPermission;
}

export class PeopleService {
  constructor(private readonly deps: PeopleDependencies) {}

  /**
   * The key behind the session and the permission it used. ⚠ THE PERMISSION FIRST: a key without it learns nothing else,
   * and the check reads now whether the key's person is a server administrator.
   */
  private async asking(session: AuthSession): Promise<Asking> {
    const { apiKey, user } = session;
    if (!apiKey) throw new AppException("API_KEY_REQUIRED", "This address is for an API key. Approve a sign-up on the admin Users page.", 403);
    const permissions = this.deps.permissions();
    const userId = user?.id;
    if (!permissions || !userId) throw new AppException(API_KEY_FORBIDDEN, NEEDS_PERMISSION.message, 403, { permission: "users:approve" });
    const keyName = apiKey.name ?? null;
    const used = await permissions.require({ keyId: apiKey.keyId, name: keyName, userId, tier: apiKey.tier }, "users:approve", NEEDS_PERMISSION);
    // Who may sign in to the server is no organization's to say, and a key made in one acts there alone.
    if (resolveScopeId(session) !== `personal:${userId}`) {
      throw new AppException(API_KEY_FORBIDDEN, "Only a key made outside any organization approves sign-ups", 403, { reason: "organization" });
    }
    return { userId, keyId: apiKey.keyId, keyName, used };
  }

  /** Approves one waiting sign-up; without `confirm` it says who that is and changes nothing. */
  async approveSignUp(session: AuthSession, ip: string | null, body: unknown): Promise<SignUpApproval> {
    const by = await this.asking(session);
    const input = APPROVE_INPUT.safeParse(body);
    if (!input.success) {
      throw new AppException("VALIDATION_ERROR", "Give userId, and confirm: true to approve. Nothing else is taken.", 400);
    }
    const { userId, confirm } = input.data;
    assertStorable({ userId });
    const users = await this.deps.users();
    const read = async (id: string): Promise<UserRecord | null> => (await users.findOne({ model: "user", where: [{ field: "id", value: id }] })) as UserRecord | null;
    const user = await read(userId);
    assertApprovable(user);
    const answer: SignUpApproval = {
      userId: user.id, name: user.name, email: user.email, emailVerified: user.emailVerified,
      createdAt: new Date(user.createdAt).toISOString(), approved: false,
    };
    if (confirm !== true) return answer;

    // ⚠ EVERY CONDITION IS IN THE UPDATE ITSELF: whatever changed since the read, such as a role, leaves the row as it is,
    // and of two calls at once only one finds it still waiting.
    const changed = await users.updateMany({
      model: "user",
      where: [
        { field: "id", value: user.id },
        { field: "signupApproved", value: false },
        { field: "role", value: "user" },
        { field: "banned", value: user.banned ?? null },
      ],
      update: { signupApproved: true },
    });
    if (changed !== 1) {
      const now = await read(userId);
      // Still waiting: something else about it changed since the read, and nothing was done.
      if (now?.signupApproved === false) throw new AppException("USER_CHANGED", "The account changed meanwhile and nothing was done. Try again.", 409);
      assertApprovable(now);
      throw notPending();
    }
    await this.record(by, ip, user, users);
    return { ...answer, approved: true };
  }

  /** The row the web writes for a change of a user, with the key and the permission it used. */
  private async record(by: Asking, ip: string | null, user: UserRecord, users: UserStore): Promise<void> {
    const actor = (await users.findOne({ model: "user", where: [{ field: "id", value: by.userId }] }).catch(() => null)) as UserRecord | null;
    await recordAudit({
      action: "user.update", actorId: by.userId, actorName: actor?.name ?? null, actorEmail: actor?.email ?? null,
      targetType: "user", targetId: user.id, targetLabel: user.email, ip,
      metadata: { apiKey: { id: by.keyId, name: by.keyName }, ...permissionAudit(by.used), changed: ["signupApproved"] },
    });
  }
}
