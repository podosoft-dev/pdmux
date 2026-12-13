import { In, IsNull, LessThan, type DataSource, type Repository } from "typeorm";

import { AutomationSlot, type SlotKind } from "./automation-slot.entity";

export function sessionResource(hostId: string, backend: string, sessionKey: string): string {
  return `session:${hostId}/${backend}/${sessionKey}`;
}

/**
 * A lease is its own resource, not the session's slot: a lease holder's dispatches
 * still take the session slot one at a time, and another caller's are refused while
 * the lease stands.
 */
export function leaseResource(hostId: string, backend: string, sessionKey: string): string {
  return `lease:${hostId}/${backend}/${sessionKey}`;
}

export function aiStartResource(hostId: string): string {
  return `host:${hostId}:ai-start`;
}

export interface SlotClaim {
  resource: string;
  organizationId: string;
  hostId: string;
  kind: SlotKind;
  holderId: string;
  ownerId?: string | null;
  expiresAt: Date;
}

/**
 * Takes and gives back resource slots: all of a step's resources in one transaction,
 * or none of them.
 *
 * ⚠ A HOLDER THAT DIED STILL HOLDS ITS SLOT UNTIL IT EXPIRES, and only then may the
 * next one take it. Every claim clears its resources' expired rows first, so a slot
 * is never stuck past its expiry waiting for the sweeper.
 */
export class AutomationSlots {
  constructor(
    private readonly dataSource: DataSource,
    private readonly slots: Repository<AutomationSlot>,
    private readonly now: () => number = Date.now,
  ) {}

  async claim(claims: SlotClaim[]): Promise<boolean> {
    if (claims.length === 0) return true;
    const resources = claims.map((claim) => claim.resource);
    await this.slots.delete({ resource: In(resources), expiresAt: LessThan(new Date(this.now())) });
    try {
      await this.dataSource.transaction(async (manager) => {
        for (const claim of claims) {
          await manager.insert(AutomationSlot, {
            resource: claim.resource,
            organizationId: claim.organizationId,
            hostId: claim.hostId,
            kind: claim.kind,
            holderId: claim.holderId,
            ownerId: claim.ownerId ?? null,
            expiresAt: claim.expiresAt,
            intervenedAt: null,
            // The same clock as `expiresAt`: a lease's start is compared with the
            // time a person typed, and the database's default is whole seconds.
            createdAt: new Date(this.now()),
          });
        }
      });
      return true;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) return false;
      throw error;
    }
  }

  /**
   * The first free one of `resources`: a resource with capacity n is n rows
   * (`host:<id>:exec#0`, `#1`). Returns the one taken, or null when all are held.
   */
  async claimOne(resources: readonly string[], claim: Omit<SlotClaim, "resource">): Promise<string | null> {
    for (const resource of resources) {
      if (await this.claim([{ ...claim, resource }])) return resource;
    }
    return null;
  }

  /** The slots a holder had, released; returns their resources so the next waiter can be woken. */
  async release(holderId: string): Promise<string[]> {
    const held = await this.slots.find({ where: { holderId } });
    if (held.length === 0) return [];
    await this.slots.delete({ holderId });
    return held.map((slot) => slot.resource);
  }

  async holder(resource: string): Promise<AutomationSlot | null> {
    const slot = await this.slots.findOne({ where: { resource } });
    if (!slot || slot.expiresAt.getTime() <= this.now()) return null;
    return slot;
  }

  /** A holder's live slot of one kind. */
  async byHolder(holderId: string, kind: SlotKind): Promise<AutomationSlot | null> {
    const slot = await this.slots.findOne({ where: { holderId, kind } });
    if (!slot || slot.expiresAt.getTime() <= this.now()) return null;
    return slot;
  }

  /** Live slots of one kind on these hosts. */
  async forHosts(hostIds: string[], kind: SlotKind): Promise<AutomationSlot[]> {
    if (hostIds.length === 0) return [];
    const rows = await this.slots.find({ where: { hostId: In(hostIds), kind } });
    return rows.filter((slot) => slot.expiresAt.getTime() > this.now());
  }

  /** Records typing at `at`, moving `intervenedAt` forward only. Whether anything changed. */
  async markIntervened(id: string, at: Date): Promise<boolean> {
    const fresh = await this.slots.update({ id, intervenedAt: IsNull() }, { intervenedAt: at });
    if (fresh.affected) return true;
    return Boolean((await this.slots.update({ id, intervenedAt: LessThan(at) }, { intervenedAt: at })).affected);
  }

  /**
   * Clears an intervention whose typing is no later than `before` and remembers `seen` as
   * acknowledged. Conditional, so typing recorded meanwhile keeps the lease stopped.
   */
  async acknowledge(id: string, before: Date, seen: Date): Promise<boolean> {
    return Boolean((await this.slots.update({ id, intervenedAt: LessThan(before) }, { intervenedAt: null, acknowledgedAt: seen })).affected);
  }

  async extend(holderId: string, expiresAt: Date): Promise<void> {
    await this.slots.update({ holderId }, { expiresAt });
  }

  /** Expired slots, removed; the sweeper decides what their holders' rows become. */
  async expire(): Promise<AutomationSlot[]> {
    const expired = await this.slots.find({ where: { expiresAt: LessThan(new Date(this.now())) } });
    if (expired.length > 0) await this.slots.delete({ id: In(expired.map((slot) => slot.id)) });
    return expired;
  }
}

/** PostgreSQL's 23505, or SQLite's UNIQUE constraint failure. */
export function isUniqueViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const driver = (error as { driverError?: { code?: unknown; message?: unknown } }).driverError;
  const code = (error as { code?: unknown }).code ?? driver?.code;
  const errno = (error as { errno?: unknown }).errno ?? (driver as { errno?: unknown } | undefined)?.errno;
  if (code === "23505" || errno === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT") return true;
  return /unique constraint|UNIQUE constraint failed|duplicate key/i.test(error.message);
}
