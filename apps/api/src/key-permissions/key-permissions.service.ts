import { AppException } from "@podosoft/podokit-contracts";
import type { JobQueue } from "@podosoft/podokit-runtime";
import { IsNull, LessThanOrEqual, type DataSource } from "typeorm";

import type { ApiKeyIdentity } from "../auth/api-key-policy";
import { recordAudit } from "../common/audit-text";
import { ProductLogger } from "../logging/product-logger";
import { ApiKeyPermission } from "./key-permission.entity";

const logger = new ProductLogger("KeyPermissions");

/**
 * What a server administrator may allow one of their own API keys for a time, beyond its tier, and the tier the key
 * needs for it. Each opens one group of what is otherwise a signed-in person's alone (docs/MCP.md §1).
 */
export const KEY_PERMISSIONS = {
  "hosts:credentials": "admin",
  "hosts:ai-sign-in": "admin",
  "hosts:ai-cli": "admin",
  "runs:override": "write",
  "conversations:use": "write",
  "teams:share": "write",
  "users:approve": "admin",
  "teams:manage": "admin",
  "organizations:invite": "admin",
} as const satisfies Record<string, "write" | "admin">;

export type KeyPermission = keyof typeof KEY_PERMISSIONS;
export const KEY_PERMISSION_NAMES = Object.keys(KEY_PERMISSIONS) as KeyPermission[];

/**
 * ⚠ THE ONE LIST OF THE PERMISSIONS THAT OPEN SOMETHING. Only these are shown, given and counted. A name joins it in the
 * change that opens its routes, never before: one given while it did nothing would start to work with an upgrade.
 */
export const OPEN_KEY_PERMISSIONS: readonly KeyPermission[] = ["hosts:credentials", "hosts:ai-sign-in", "hosts:ai-cli", "runs:override", "conversations:use", "teams:share", "users:approve", "teams:manage", "organizations:invite"];

/** For how many days one is given. ⚠ A CLOSED LIST: there is no permission without an end, and none beyond 90 days. */
export const KEY_PERMISSION_DAYS = [1, 7, 30, 90] as const;
export type KeyPermissionDays = (typeof KEY_PERMISSION_DAYS)[number];

const DAY_MS = 86_400_000;
/** How long a permission that ended is kept, for whoever looks up what a key could do. The audit log stays longer. */
const KEPT_DAYS = 90;
/** How often one key's refusals for one permission are recorded: a program that keeps asking is one row in this time. */
export const REFUSAL_RECORD_EVERY_MS = 60 * 60_000;
export const KEY_PERMISSIONS_SWEEP_JOB = "pdmux.key-permissions.sweep";
const KEY_PERMISSIONS_SWEEP_EVERY_MS = 60 * 60_000;

/** A verified key asking, whichever door it came through. `tier` null: a credential that can hold no permission. */
export type PermissionKey = Pick<ApiKeyIdentity, "keyId" | "name" | "userId"> & { tier: ApiKeyIdentity["tier"] | null };

export interface HeldPermission {
  id: string;
  name: KeyPermission;
  expiresAt: Date;
}

/** How a door refuses, in the words it always used; the missing permission's name is added to them. */
export interface PermissionRefusal {
  code: string;
  message: string;
  status: number;
  /** What else the door's refusal always carried. */
  details?: Record<string, unknown>;
  /** What it was about, for the audit row. */
  about?: { type: string; id: string };
}

function isKeyPermission(value: string): value is KeyPermission {
  return Object.hasOwn(KEY_PERMISSIONS, value);
}

export function tierAllows(tier: string | null, permission: KeyPermission): boolean {
  return tier === "admin" || (tier === "write" && KEY_PERMISSIONS[permission] === "write");
}

/** What the audit row of something done with a permission adds to the person and the key: which permission, and which giving of it. */
export function permissionAudit(held: HeldPermission): { permission: { id: string; name: KeyPermission } } {
  return { permission: { id: held.id, name: held.name } };
}

function refusalKey(keyId: string, permission: string, unread: boolean): string {
  return `${keyId} ${permission} ${unread}`;
}

function notFound(): AppException {
  return new AppException("KEY_PERMISSION_NOT_FOUND", "This permission does not exist.", 404);
}

/** Removes old permissions every hour. */
export function startKeyPermissionsSweep(queue: Pick<JobQueue, "process" | "schedule">, permissions: Pick<KeyPermissionsService, "sweep">): void {
  void queue.process(KEY_PERMISSIONS_SWEEP_JOB, () => permissions.sweep());
  void queue.schedule(KEY_PERMISSIONS_SWEEP_JOB, KEY_PERMISSIONS_SWEEP_JOB, {}, { everyMs: KEY_PERMISSIONS_SWEEP_EVERY_MS }).catch(() => undefined);
}

export class KeyPermissionsService {
  /** When each refusal was last recorded, by key, permission and cause; what is older than the period is dropped. */
  private readonly recorded = new Map<string, number>();
  private readonly takenBack: ((row: Pick<ApiKeyPermission, "keyId" | "permission">) => void)[] = [];

  constructor(
    private readonly dataSource: DataSource,
    /** ⚠ READ NOW, never from the session or a cache: a giver who was demoted takes the permission with them. */
    readonly isServerAdmin: (userId: string) => Promise<boolean>,
    private readonly now: () => number = Date.now,
    /** A test asks the check for groups that are not open yet; nothing else gives this. */
    private readonly open: readonly KeyPermission[] = OPEN_KEY_PERMISSIONS,
  ) {}

  /** The permissions that count for this key at this moment. Throws when they cannot be read. */
  async held(key: PermissionKey): Promise<HeldPermission[]> {
    const rows = await this.dataSource.getRepository(ApiKeyPermission).findBy({ keyId: key.keyId, grantedBy: key.userId, endedAt: IsNull() });
    const held = rows.flatMap(({ id, permission, expiresAt }) =>
      this.isOpen(permission) && tierAllows(key.tier, permission) && expiresAt.getTime() > this.now() ? [{ id, name: permission, expiresAt }] : []);
    return held.length > 0 && (await this.isServerAdmin(key.userId)) ? held : [];
  }

  /**
   * ⚠ THE ONE CHECK, FOR REST AND MCP ALIKE. It lifts only "this is a key": what the person may not do, and the key's
   * tier, organization and hosts, are still for the caller to judge. Permissions that cannot be read are none, and the
   * refusal, its audit row and the server's log say that they could not be read, not that one is missing.
   * A refusal leaves an audit row here; what is done with the answer is recorded by the door, with `permissionAudit`.
   */
  async require(key: PermissionKey, permission: KeyPermission, refusal: PermissionRefusal): Promise<HeldPermission> {
    return this.requireOne(key, [permission], refusal);
  }

  /** As `require`, for what any one of several permissions opens. A refusal names them all, and in `details.permission` the first. */
  async requireOne(key: PermissionKey, permissions: readonly [KeyPermission, ...KeyPermission[]], refusal: PermissionRefusal): Promise<HeldPermission> {
    const [permission] = permissions;
    const names = permissions.join(" or ");
    const several = permissions.length > 1 ? { permissions } : {};
    let unread = false;
    const held = await this.held(key).catch((error: unknown): HeldPermission[] => {
      unread = true;
      logger.error(`The extra permissions of API key ${key.keyId} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    });
    const found = held.find(({ name }) => permissions.includes(name));
    if (found) return found;
    // Each is noted, so that giving or taking back any of them starts the hour anew.
    if (permissions.map((name) => this.recordsNow(refusalKey(key.keyId, name, unread))).includes(true)) {
      // Written now, as other security records are: one that a crash lost would stay unrecorded for the hour.
      await recordAudit({
        action: "key.permission.refused", actorId: key.userId,
        targetType: "api-key", targetId: key.keyId, targetLabel: key.name,
        metadata: {
          apiKey: { id: key.keyId, name: key.name }, permission: { name: permission }, ...several, code: refusal.code,
          ...(refusal.about ? { about: refusal.about } : {}), ...(unread ? { unread } : {}),
        },
      });
    }
    const why = unread ? `the server could not read whether this key has the permission ${names}` : `missing permission: ${names}`;
    throw new AppException(refusal.code, `${refusal.message} (${why})`, refusal.status, { ...refusal.details, permission, ...several, ...(unread ? { unread } : {}) });
  }

  private recordsNow(refusal: string): boolean {
    const now = this.now();
    for (const [each, at] of this.recorded) if (now - at >= REFUSAL_RECORD_EVERY_MS) this.recorded.delete(each);
    if (this.recorded.has(refusal)) return false;
    this.recorded.set(refusal, now);
    return true;
  }

  /** A permission given or taken back starts the hour anew: a refusal after a take-back is news, whatever was recorded before it. */
  private recordsAnew(keyId: string, permission: string): void {
    for (const unread of [true, false]) this.recorded.delete(refusalKey(keyId, permission, unread));
  }

  /** Whether this version knows the name and something is open to it. */
  isOpen(permission: string): permission is KeyPermission {
    return isKeyPermission(permission) && this.open.includes(permission);
  }

  /** The person's permissions that nobody ended, those that ran out included. */
  async list(userId: string): Promise<ApiKeyPermission[]> {
    return this.dataSource.getRepository(ApiKeyPermission).find({ where: { grantedBy: userId, endedAt: IsNull() }, order: { permission: "ASC" } });
  }

  /** Gives a key permissions, each in place of the one it had. Who may, and whose key it is, was judged by the route. */
  async give(userId: string, keyId: string, permissions: readonly KeyPermission[], days: KeyPermissionDays): Promise<ApiKeyPermission[]> {
    if (!KEY_PERMISSION_DAYS.includes(days)) throw new AppException("VALIDATION_ERROR", "Give a permission for 1, 7, 30 or 90 days.", 400);
    const grantedAt = new Date(this.now());
    const expiresAt = new Date(this.now() + days * DAY_MS);
    const all = await this.dataSource.transaction(async (manager) => {
      // Two givings to one key take turns, so the later one ends what the earlier one made. SQLite has one writer anyway.
      if (this.dataSource.options.type === "postgres") {
        await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`key-permissions:${keyId}`]);
      }
      const rows = manager.getRepository(ApiKeyPermission);
      const given: ApiKeyPermission[] = [];
      for (const permission of new Set(permissions)) {
        await rows.update({ keyId, permission, endedAt: IsNull() }, { endedAt: grantedAt, endedBy: userId });
        given.push(await rows.save(rows.create({ keyId, permission, grantedBy: userId, grantedAt, expiresAt, endedAt: null, endedBy: null })));
      }
      return given;
    });
    for (const { permission } of all) this.recordsAnew(keyId, permission);
    return all;
  }

  /** Told of each permission that was taken back, before whoever took it back is answered: to end what goes on with it. */
  onTakenBack(listener: (row: Pick<ApiKeyPermission, "keyId" | "permission">) => void): void {
    this.takenBack.push(listener);
  }

  /** Ends one of the person's permissions. The next call no longer has it, and what runs with it is ended (`onTakenBack`). */
  async takeBack(userId: string, id: string): Promise<ApiKeyPermission> {
    const rows = this.dataSource.getRepository(ApiKeyPermission);
    const open = { id, grantedBy: userId, endedAt: IsNull() };
    const row = await rows.findOneBy(open);
    if (!row) throw notFound();
    // Given again or taken back since it was read: this call ended nothing, and must not say that it did.
    const { affected } = await rows.update(open, { endedAt: new Date(this.now()), endedBy: userId });
    if (!affected) throw notFound();
    this.recordsAnew(row.keyId, row.permission);
    for (const tell of this.takenBack) tell(row);
    return row;
  }

  /** Removes what ended, or ran out, more than 90 days ago. */
  async sweep(): Promise<void> {
    const before = LessThanOrEqual(new Date(this.now() - KEPT_DAYS * DAY_MS));
    await this.dataSource.getRepository(ApiKeyPermission).delete([{ endedAt: before }, { expiresAt: before }]);
  }
}
