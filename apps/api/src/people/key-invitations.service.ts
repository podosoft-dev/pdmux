import type { SQL } from "bun";
import type { User } from "better-auth";
import { z } from "zod";

import type { AuditEntry } from "../audit/audit-events";
import { API_KEY_FORBIDDEN } from "@podosoft/podokit-contracts";
import type { ActingPerson } from "../auth/key-acting";
import type { InvitationRules, PersonInvites } from "../auth/key-invitations";
import { assertOrganizationsEnabled, mayAddMember, ORGANIZATION_FORBIDDEN, organizationRoleNames, readOrganizationRoles } from "../auth/org-members";
import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import { isDatabaseUnavailable } from "../database/database";
import { keyNow, type KeysNow } from "../key-permissions/key-now";
import { permissionAudit, type HeldPermission, type KeyPermissionsService, type PermissionKey, type PermissionRefusal } from "../key-permissions/key-permissions.service";
import type { SentInvitation, SentInvitations } from "../key-permissions/sent-invitations";
import { ProductLogger } from "../logging/product-logger";
import type { KeyCaller } from "./key-teams.service";

const logger = new ProductLogger("KeyInvitations");

/**
 * Invitations to one organization, for a personal API key with the extra permission `organizations:invite`. A signed-in
 * person invites in the web app and is not answered here.
 *
 * - ⚠ A MEMBER TYPES ON EVERY HOST OF THE ORGANIZATION. So a key invites only somebody who has an approved account on this
 *   server, always as an ordinary member, and only into the organization it was made in.
 * - ⚠ THE INVITATION'S ID IS THE LINK. It leaves this class to Better Auth's mail and nowhere else: not to an answer, an
 *   error, an audit row or a log line.
 * - ⚠ AN INVITATION LASTS NO LONGER THAN THE PERMISSION IT WAS MADE WITH (`mayAccept`). A person's own are not touched.
 *   One that is over is cancelled when somebody invites the same address.
 */

/** A key makes none while this many wait. Better Auth lets people go on to 100, so a key never closes the door to them. */
export const KEY_INVITATIONS_WAITING_MAX = 50;
/** How many one key makes within an hour, those that were cancelled or whose mail failed included. */
export const KEY_INVITATIONS_AN_HOUR = 20;
/** Better Auth's own time for an invitation, which this server does not change. */
export const INVITATION_HOURS = 48;

const HOUR_MS = 3_600_000;
/** How long an answer waits to hear what the mail server said. */
const MAIL_ANSWER_MS = 15_000;
const NEEDS: PermissionRefusal = { code: API_KEY_FORBIDDEN, message: "This API key may not invite people", status: 403 };

export interface NewInvitation {
  id: string;
  email: string;
  organizationId: string;
}

export interface KeyInvitationsDependencies {
  sql: SQL;
  flags: () => Promise<{ organization: boolean }>;
  permissions: () => Pick<KeyPermissionsService, "require" | "held">;
  sent: SentInvitations;
  /** How the key itself is read again: it may be deleted, turned off or run out while a call goes on. */
  keys: KeysNow;
  /** The key as it is stored now; null when it is gone, turned off or past its end. */
  keyOf: (keyId: string) => Promise<PermissionKey | null>;
  userOf: (userId: string) => Promise<User | null>;
  /** Whether a mail would leave this server at all. */
  mailSet: () => Promise<boolean>;
  newId: () => string;
  /** Better Auth's own way to invite, as this person, under the id given; `storedId` is the one it took. `mail`: whether the mail server took the message. */
  createInvitation: (person: ActingPerson, invitation: NewInvitation) => Promise<{ storedId: string; expiresAt: Date; mail: Promise<boolean> }>;
  /** Runs `work` while no other key invites into that organization, in this process or another replica. */
  exclusively: <T>(organizationId: string, work: () => Promise<T>) => Promise<T>;
  audit: (entry: AuditEntry) => Promise<void>;
  now?: () => number;
  mailAnswerMs?: number;
}

export interface InvitationPlan {
  email: string;
  name: string;
  /** Whether that account ever proved that the address is its own. */
  emailVerified: boolean;
  organization: { id: string; name: string };
  role: "member";
  /** How many hosts a member of this organization can type on. */
  hosts: number;
  hours: number;
  /** When the key's permission ends, and with it the invitation. */
  permissionEndsAt: string;
  /** All of it in words. */
  says: string;
}

export interface InvitationMade {
  invitation: { email: string; role: "member"; organization: { id: string; name: string }; expiresAt: string; permissionEndsAt: string };
  /** `accepted`: the mail server took it. `not-confirmed`: it has not answered yet. A refused mail is an error, not an answer. */
  mail: "accepted" | "not-confirmed";
}

const inviteSchema = z.strictObject({ email: z.string().max(320), confirm: z.boolean().optional() });

function refused(code: string, message: string, status = 409, details?: Record<string, unknown>): AppException {
  return new AppException(code, message, status, details);
}

function parseEmail(body: unknown): string {
  const parsed = inviteSchema.safeParse(body);
  if (!parsed.success) throw refused("VALIDATION_ERROR", "Send the email address of one person, and nothing else but confirm. A key invites as an ordinary member only", 400);
  const email = parsed.data.email.trim().toLowerCase();
  assertStorable({ email });
  if (!z.email().safeParse(email).success) throw refused("VALIDATION_ERROR", "This is not an email address", 400);
  return email;
}

/** Who invited the address again, as the audit row of what that cancels names them. */
type Cause = Pick<AuditEntry, "actorId" | "actorName" | "actorEmail" | "ip"> & { apiKey?: { id: string; name: string | null } };

/** Anything but the product's own refusals, without its words: a database names rows and values in them, the id among these. */
async function plainly<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    // Both doors answer an unreachable database as 503 by themselves.
    if (error instanceof AppException || isDatabaseUnavailable(error)) throw error;
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    logger.error(`An invitation of an API key failed (${String(name ?? "no name")}, ${String(code ?? "no code")})`);
    throw new AppException("INTERNAL_ERROR", "Internal server error", 500);
  }
}

interface Account {
  id: string;
  name: string;
  emailVerified: boolean | number;
  signupApproved: boolean | number | null;
  banned: boolean | number | null;
  banExpires: Date | string | null;
}

interface Judged {
  account: Account;
  organization: { id: string; name: string };
  /** What keys made for this address that nobody can accept any more: not in the way, and cancelled before a new one is made. */
  ended: string[];
}

export class KeyInvitationsService implements InvitationRules {
  constructor(private readonly deps: KeyInvitationsDependencies) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * The permission, the key as it is now, its own organization, then the switch: the permission first, so that a key
   * without it learns nothing.
   */
  private async asking({ key, organizationId }: KeyCaller): Promise<{ used: HeldPermission; organizationId: string }> {
    const used = await this.deps.permissions().require(key, "organizations:invite", NEEDS);
    if ((await keyNow(key.keyId, key.userId, this.deps.keys))?.tier !== key.tier) {
      throw new AppException("UNAUTHORIZED", "This API key no longer works", 401);
    }
    if (organizationId === null) {
      throw new AppException(API_KEY_FORBIDDEN, "People are invited with a key made in their organization", 403, { reason: "organization" });
    }
    assertOrganizationsEnabled(await this.deps.flags());
    return { used, organizationId };
  }

  /**
   * Everything an invitation of this address would be refused for. Each case has a code of its own: whoever can hold such a
   * key is a server administrator, and an admin-tier key lists every account and its state anyway (`GET /admin/users`).
   */
  private async judge(key: PermissionKey, organizationId: string, email: string): Promise<Judged> {
    const { sql } = this.deps;
    const roles = await readOrganizationRoles(sql, key.userId, organizationId);
    const [organization] = await sql<Array<{ id: string; name: string }>>`SELECT "id", "name" FROM "organization" WHERE "id" = ${organizationId}`;
    if (!roles || !organization || !mayAddMember(roles, ["member"], { invitation: ["create"] })) {
      throw refused(ORGANIZATION_FORBIDDEN, "Your role in this organization does not allow this", 403);
    }
    if (!(await this.deps.mailSet())) throw refused("INVITE_MAIL_NOT_SET", "This server has no mail server set, so nobody would get the invitation");

    const [account] = await sql<Account[]>`
      SELECT "id", "name", "emailVerified", "signupApproved", "banned", "banExpires" FROM "user" WHERE LOWER("email") = ${email}
    `;
    if (!account) throw refused("INVITE_NO_ACCOUNT", "Nobody on this server has an account with this address. They sign up first, or a person invites them in the web app", 404);
    if (await readOrganizationRoles(sql, account.id, organizationId)) throw refused("USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION", "This person is in the organization already");
    // Better Auth stores an account from before approvals without a value, and takes it as approved.
    if (account.signupApproved === false || account.signupApproved === 0) throw refused("INVITE_NOT_APPROVED", "An administrator has not approved this account yet");
    if (account.banned && (account.banExpires === null || new Date(account.banExpires).getTime() > this.now())) {
      throw refused("INVITE_BANNED", "This account is banned on this server");
    }

    const waiting = (await sql<Array<{ id: string; email: string; expiresAt: Date | string }>>`
      SELECT "id", "email", "expiresAt" FROM "invitation" WHERE "organizationId" = ${organizationId} AND "status" = 'pending'
    `).filter(({ expiresAt }) => new Date(expiresAt).getTime() > this.now());
    const theirs = waiting.filter((each) => each.email.toLowerCase() === email).map(({ id }) => id);
    const ended = (await this.ofKeys(theirs, account.id)).filter(({ acceptable }) => !acceptable).map(({ id }) => id);
    // ⚠ NEITHER PROLONGED NOR REPLACED: the one that waits may be a person's, and for another role.
    if (theirs.length > ended.length) {
      throw refused("USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION", "An invitation for this address waits already. Only a person can cancel it or send it again");
    }
    const others = waiting.length - ended.length;
    if (others >= KEY_INVITATIONS_WAITING_MAX) {
      throw refused("INVITE_LIMIT", `${others} invitations wait in this organization, and an API key makes none beyond ${KEY_INVITATIONS_WAITING_MAX}`);
    }
    const lately = await this.deps.sent.timesAfter(key.keyId, new Date(this.now() - HOUR_MS));
    if (lately.length >= KEY_INVITATIONS_AN_HOUR) {
      const again = new Date(lately[lately.length - KEY_INVITATIONS_AN_HOUR]!.getTime() + HOUR_MS).toISOString();
      throw refused("INVITE_HOURLY_LIMIT", `An API key makes ${KEY_INVITATIONS_AN_HOUR} invitations an hour, those that were cancelled included. The next one is possible at ${again}`, 429, { again });
    }
    return { account, organization, ended };
  }

  /** Judges an invitation as `invite` would, says what it opens, and makes nothing. */
  async plan(caller: KeyCaller, body: unknown): Promise<{ plan: InvitationPlan; used: HeldPermission }> {
    return plainly(async () => {
      const { used, organizationId } = await this.asking(caller);
      const email = parseEmail(body);
      const { account, organization } = await this.judge(caller.key, organizationId, email);
      const [row] = await this.deps.sql<Array<{ count: number | string }>>`SELECT count(*) AS "count" FROM "hosts" WHERE "organizationId" = ${organizationId}`;
      const hosts = Number(row?.count ?? 0);
      const emailVerified = Boolean(account.emailVerified);
      const permissionEndsAt = used.expiresAt.toISOString();
      const says = `${email} (${JSON.stringify(account.name)}${emailVerified ? "" : ", an address the account never confirmed"}) would be invited to the organization ${JSON.stringify(organization.name)} as an ordinary member. `
        + `A member can type commands on every host of the organization, ${hosts} now. `
        + `The invitation can be accepted for ${INVITATION_HOURS} hours, and not after this key's permission ends (${permissionEndsAt}). Whoever has joined by then stays.`;
      return { plan: { email, name: account.name, emailVerified, organization, role: "member", hosts, hours: INVITATION_HOURS, permissionEndsAt, says }, used };
    });
  }

  async invite(caller: KeyCaller, body: unknown): Promise<InvitationMade & { used: HeldPermission }> {
    return plainly(async () => {
      const { organizationId } = await this.asking(caller);
      const email = parseEmail(body);
      const { key, clientAddress } = caller;
      const user = await this.deps.userOf(key.userId);
      if (!user || !key.tier) throw refused(ORGANIZATION_FORBIDDEN, "Your role in this organization does not allow this", 403);
      const person: ActingPerson = { user, key: { keyId: key.keyId, name: key.name, userId: key.userId, tier: key.tier, scopes: [], organizationId }, clientAddress };
      const id = this.deps.newId();
      // ⚠ BOTH LIMITS ARE COUNTED INSIDE, with what the last one made already there to count.
      const { made, organization, account, used } = await this.deps.exclusively(organizationId, async () => {
        const judged = await this.judge(key, organizationId, email);
        // Waiting for the others may have taken a while.
        const { used } = await this.asking(caller);
        const cause: Cause = { actorId: key.userId, actorName: user.name, actorEmail: user.email, ip: clientAddress, apiKey: { id: key.keyId, name: key.name } };
        for (const old of judged.ended) await this.cancelForNew(old, email, judged.organization, cause);
        await this.deps.sent.add(id, key, used, judged.account.id, new Date(this.now()));
        try {
          const made = await this.deps.createInvitation(person, { id, email, organizationId });
          if (made.storedId !== id) {
            // ⚠ UNDER ANOTHER ID IT WOULD PASS FOR A PERSON'S. A Better Auth that chooses ids in another way ends here.
            await this.cancel(made.storedId);
            throw new Error("Better Auth did not take the id it was given");
          }
          return { ...judged, used, made };
        } catch (error) {
          await this.cancel(id);
          throw error;
        }
      });

      const record = (mail: "accepted" | "not-confirmed" | "failed"): Promise<void> => this.deps.audit({
        action: "key.permission.used", actorId: key.userId, actorName: user.name, actorEmail: user.email, ip: clientAddress,
        targetType: "organization", targetId: organizationId, targetLabel: organization.name,
        metadata: { did: "organization.invite", organizationId, email, userId: account.id, role: "member", mail, apiKey: { id: key.keyId, name: key.name }, ...permissionAudit(used) },
      });
      // Nobody got the link, so nothing is left to wait for, and the address is free again.
      const failed = made.mail.then(async (taken) => {
        if (!taken) await this.cancel(id);
        return !taken;
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const mail = await Promise.race([
        failed.then((yes) => (yes ? "failed" as const : "accepted" as const)),
        new Promise<"not-confirmed">((resolve) => { timer = setTimeout(() => resolve("not-confirmed"), this.deps.mailAnswerMs ?? MAIL_ANSWER_MS); }),
      ]);
      clearTimeout(timer);
      await record(mail);
      // The answer is long gone when a slow mail fails: only the audit log can still say so.
      if (mail === "not-confirmed") void failed.then((yes) => (yes ? record("failed") : undefined)).catch(() => logger.error("The late failure of an invitation's mail could not be recorded"));
      if (mail === "failed") throw refused("INVITE_MAIL_FAILED", "The mail server did not take the invitation, so it was cancelled", 502);
      return {
        invitation: { email, role: "member", organization, expiresAt: made.expiresAt.toISOString(), permissionEndsAt: used.expiresAt.toISOString() },
        mail, used,
      };
    });
  }

  /** Never fails: `mayAccept` still judges one that could not be cancelled. Whether this call is what cancelled it. */
  private async cancel(invitationId: string): Promise<boolean> {
    try {
      const cancelled = await this.deps.sql`UPDATE "invitation" SET "status" = 'canceled' WHERE "id" = ${invitationId} AND "status" = 'pending' RETURNING "id"`;
      return cancelled.length > 0;
    } catch {
      logger.error("An invitation of an API key could not be cancelled; it ends by itself");
      return false;
    }
  }

  /** An old one of a key, cancelled because its address is invited again. ⚠ The row has the address and never the id. */
  private async cancelForNew(invitationId: string, email: string, organization: { id: string; name: string }, { apiKey, ...actor }: Cause): Promise<void> {
    if (!(await this.cancel(invitationId))) return;
    await this.deps.audit({
      action: "organization.invite_cancel", ...actor, targetType: "invitation", targetId: null, targetLabel: email,
      metadata: { organizationId: organization.id, organization: organization.name, ...(apiKey ? { apiKey } : {}) },
    });
  }

  /**
   * Whether this person may still accept this invitation. One no key made: yes, as far as this is concerned. One a key made:
   * only the person it was made for, and only while the very giving of the permission it was made with counts. The
   * permission given again is another giving.
   */
  async mayAccept(invitationId: string, userId: string): Promise<boolean> {
    const sent = await this.deps.sent.find(invitationId, userId);
    return !sent || this.acceptable(sent);
  }

  private async acceptable(sent: SentInvitation): Promise<boolean> {
    if (!sent.forThem) return false;
    const key = await this.deps.keyOf(sent.keyId);
    return key !== null && (await this.deps.permissions().held(key)).some(({ id, name }) => id === sent.givingId && name === "organizations:invite");
  }

  /** Of these invitations, those that keys made, and whether this account could still accept each. */
  private async ofKeys(invitationIds: readonly string[], userId: string): Promise<Array<{ id: string; acceptable: boolean }>> {
    const made: Array<{ id: string; acceptable: boolean }> = [];
    for (const id of invitationIds) {
      const sent = await this.deps.sent.find(id, userId);
      if (sent) made.push({ id, acceptable: await this.acceptable(sent) });
    }
    return made;
  }

  /**
   * ⚠ BETTER AUTH TAKES WHAT A KEY MADE FOR A PERSON'S: it answers "already invited" for one that nobody can accept any more,
   * and asked to send again it mails that same link. So the first is cancelled here, and with `resend` every one a key made
   * for this address: Better Auth then makes a new one, the person's own.
   */
  async beforePersonInvites({ inviterId, organizationId, email, role, resend, clientAddress }: PersonInvites): Promise<void> {
    const { sql } = this.deps;
    const roles = await readOrganizationRoles(sql, inviterId, organizationId);
    // ⚠ BETTER AUTH JUDGES THIS ONLY AFTERWARDS. Somebody who may not invite cancels nothing either.
    if (!roles || !mayAddMember(roles, organizationRoleNames(role), { invitation: ["create"] })) return;
    const address = email.toLowerCase();
    const waiting = await sql<Array<{ id: string }>>`
      SELECT "id" FROM "invitation" WHERE "organizationId" = ${organizationId} AND "status" = 'pending' AND LOWER("email") = ${address}
    `;
    if (waiting.length === 0) return;
    const [account] = await sql<Array<{ id: string }>>`SELECT "id" FROM "user" WHERE LOWER("email") = ${address}`;
    const over = (await this.ofKeys(waiting.map(({ id }) => id), account?.id ?? "")).filter(({ acceptable }) => resend || !acceptable);
    if (over.length === 0) return;
    const inviter = await this.deps.userOf(inviterId);
    const [organization] = await sql<Array<{ name: string }>>`SELECT "name" FROM "organization" WHERE "id" = ${organizationId}`;
    const cause: Cause = { actorId: inviterId, actorName: inviter?.name ?? null, actorEmail: inviter?.email ?? null, ip: clientAddress };
    for (const { id } of over) await this.cancelForNew(id, address, { id: organizationId, name: organization?.name ?? organizationId }, cause);
  }

  /** The permission of this key was taken back: cancels what waits of what it made, so that people can invite those anew. */
  async takenBack(keyId: string): Promise<void> {
    const until = new Date(this.now());
    try {
      const waiting = await this.deps.sql<Array<{ id: string }>>`SELECT "id" FROM "invitation" WHERE "status" = 'pending'`;
      for (const id of await this.deps.sent.madeBy(keyId, waiting.map(({ id }) => id), until)) await this.cancel(id);
    } catch {
      logger.error(`The invitations of API key ${keyId} could not be cancelled; they can no longer be accepted`);
    }
  }
}
