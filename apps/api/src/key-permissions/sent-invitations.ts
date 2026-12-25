import { createHash } from "node:crypto";
import { MoreThan, type DataSource } from "typeorm";

import { ApiKeyPermission } from "./key-permission.entity";
import type { HeldPermission, PermissionKey } from "./key-permissions.service";

/** What such a row has in place of a permission's name. ⚠ Never a name of `KEY_PERMISSIONS`. */
export const INVITATION_SENT = "invitation-sent";

/** A row's id for a text of any length: the first 128 bits of its hash. */
function idFor(text: string): string {
  const hex = createHash("sha256").update(text).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
}

export interface SentInvitation {
  keyId: string;
  /** The giving of the permission it was made with. */
  givingId: string;
  /** Whether it was made for the person who asks. */
  forThem: boolean;
}

/**
 * The invitations API keys made, in the table of the permissions they made them with: which key, by which giving, for
 * whom. They outlast a restart and are the same for all replicas, because they decide who may accept and how many a key
 * may still make. `KeyPermissionsService.sweep` removes them 90 days later.
 *
 * ⚠ AN INVITATION'S ID IS NOT STORED, ONLY ITS HASH: whoever has the id can accept.
 */
export class SentInvitations {
  constructor(private readonly dataSource: DataSource) {}

  /** ⚠ CALLED BEFORE THE INVITATION IS MADE, so that there is never one of a key's that looks like a person's. */
  async add(invitationId: string, key: PermissionKey, used: HeldPermission, invitedUserId: string, at: Date): Promise<void> {
    await this.dataSource.getRepository(ApiKeyPermission).insert({
      id: idFor(invitationId), keyId: key.keyId, permission: INVITATION_SENT, grantedBy: key.userId,
      // Ended from the start: a key has one open row of a name, and nothing takes an ended one for a permission.
      grantedAt: at, expiresAt: at, endedAt: at, endedBy: `${used.id} ${idFor(invitedUserId)}`,
    });
  }

  /** Null when no key made this invitation. */
  async find(invitationId: string, userId: string): Promise<SentInvitation | null> {
    const row = await this.dataSource.getRepository(ApiKeyPermission).findOneBy({ id: idFor(invitationId), permission: INVITATION_SENT });
    if (!row) return null;
    const [givingId = "", invited] = (row.endedBy ?? "").split(" ");
    return { keyId: row.keyId, givingId, forThem: invited === idFor(userId) };
  }

  /** When this key made each invitation after `since`, the oldest first, whatever became of them. */
  async timesAfter(keyId: string, since: Date): Promise<Date[]> {
    const rows = await this.dataSource.getRepository(ApiKeyPermission).find({
      where: { keyId, permission: INVITATION_SENT, grantedAt: MoreThan(since) }, order: { grantedAt: "ASC" },
    });
    return rows.map(({ grantedAt }) => grantedAt);
  }

  /** Of these invitations, those this key had made by `until`. */
  async madeBy(keyId: string, invitationIds: readonly string[], until: Date): Promise<string[]> {
    const rows = await this.dataSource.getRepository(ApiKeyPermission).findBy({ keyId, permission: INVITATION_SENT });
    const made = new Set(rows.filter(({ grantedAt }) => grantedAt <= until).map(({ id }) => id));
    return invitationIds.filter((id) => made.has(idFor(id)));
  }
}
