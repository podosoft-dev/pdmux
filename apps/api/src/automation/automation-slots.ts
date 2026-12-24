import { createHash } from "node:crypto";
import { accountKey } from "@pdmux/core";
import { In, IsNull, LessThan, LessThanOrEqual, Like, MoreThan, MoreThanOrEqual, Not, type DataSource, type EntityManager, type Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import type { AuditEntry } from "../audit/audit-events";
import { recordAudit } from "../common/audit-text";
import { AutomationSlot, type LeaseGrants, type SlotKind } from "./automation-slot.entity";
import type { InterventionBasis } from "./intervention";
import { cutText } from "../common/text-cut";
import { openingResource, readOpenedResource } from "./opened-session";

/** Most grants one lease holds (`LEASE_GRANTS_MAX` of `@pdmux/protocol`). */
export const LEASE_GRANT_LIMIT = 8;

/** What attaching grants to a lease came to. */
export type GrantAttach =
  | { ok: true; added: string[]; names: string[] }
  | { ok: false; code: "GRANT_NO_LEASE" | "GRANT_LIMIT_REACHED"; message: string };

/** The grants a lease row holds now: none when they were attached for another holder. */
export function liveGrants(slot: Pick<AutomationSlot, "kind" | "holderId" | "grants">): string[] {
  if (slot.kind !== "lease" || !slot.grants || slot.grants.holderId !== slot.holderId) return [];
  return slot.grants.names;
}

/** The audit entry for grants that ended with their lease; the session comes from the resource. */
export function grantEndedAudit(slot: AutomationSlot, reason: "released" | "expired"): AuditEntry | null {
  const names = liveGrants(slot);
  if (names.length === 0 || !slot.grants) return null;
  return {
    action: "lease.grant.ended",
    targetType: "workflow-run",
    targetId: slot.grants.runId,
    metadata: { runId: slot.grants.runId, hostId: slot.hostId, session: slot.resource, grants: names, reason, decidedBy: slot.grants.by.map((person) => person.id) },
  };
}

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

/**
 * The account an AI CLI bills to: `provider` is the CLI's id and `label` its account's name as a host gives it. One name for
 * what `accountKey` calls one account, so a Claude and a Codex account of one name are two slots, and `Work` and `work` of
 * one CLI are the same one. Its NUL becomes a slash, which no provider has in it: PostgreSQL takes no NUL in a text.
 *
 * ⚠ THE VERSION BEFORE NAMED IT BY THE LABEL ALONE (`account:work`). A slot it still holds during an upgrade meets none of
 * these, so until its lease ends another run can take the same account beside it. It goes with that lease, as it
 * always did (`release`, `expire`); no migration renames it.
 */
export function accountResource(provider: string, label: string): string {
  return `account:${accountKey(provider, label).replace("\u0000", "/")}`;
}

/** A holder's id made from words: the column takes nothing but a UUID. */
export function uuidOf(words: string): string {
  const hex = createHash("sha256").update(words).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The places of an AI (`workflow_ais`). One row for each session or step that uses it, `ai:<id>#0`, `#1`, and ⚠ ONE PLACE FOR ALL THE ROWS
 * OF A RUN (`aiUsers`): a run whose judge waited for the place of its own session would wait for itself. The place is free once the last of
 * them went. ⚠ COUNTED BY WHO HAS LIVE ROWS, NOT BY THEIR NUMBER: a limit that was lowered puts nobody out, and gives no place before fewer
 * than that are left.
 */
export const aiPlaces = (aiId: string): string => `ai:${aiId}#`;
/** Who uses an AI, by the rows of its places: runs, and holders that no run has. */
export const aiUsers = (rows: readonly Pick<AutomationSlot, "runId" | "holderId">[]): Set<string> => new Set(rows.map(({ runId, holderId }) => runId ?? holderId));
/** Where an AI rests (`ai-rest.ts`), one row for each host. */
export const aiRests = (aiId: string): string => `ai-rest:${aiId}/`;

export interface AiPlace {
  aiId: string;
  /** The most runs that may use it at once; null for no limit. The place is written down all the same, for one that is set later. */
  max: number | null;
  /** A holder whose place, of whichever AI, this one replaces: a step's own, kept while it opened a session. */
  instead?: string;
}

export interface PickLimit {
  workflowId: string;
  maxPerHost: number;
  /** A continuation takes its leases before inserting its run. */
  carrying?: boolean;
  /** Names of opened sessions that are not counted: the ones the asker is about to take or open itself. */
  own?: readonly string[];
}

/**
 * Why a workflow may take no more sessions on a host. `held`: its runs use as many as it may. `left`: it would have room, but for
 * sessions its runs opened and left behind.
 */
export type PickFull = "held" | "left";

export interface SlotClaim {
  /** The claim's own id, for a holder that may come to hold another one (`releaseClaim`); the database makes one otherwise. */
  id?: string;
  resource: string;
  organizationId: string;
  hostId: string;
  kind: SlotKind;
  holderId: string;
  ownerId?: string | null;
  /** A lease a workflow run took: that run (`AutomationSlot.runId`). */
  runId?: string | null;
  /** A lease: when the session it holds was created, where its host says it (`AutomationSlot.sessionCreatedAt`). */
  sessionCreatedAt?: number | null;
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
    /** Where the end of a lease's grants is recorded; every path that deletes a row reports here. */
    private readonly audit: (entry: AuditEntry) => void = (entry) => void recordAudit(entry).catch(() => undefined),
  ) {}

  private readonly endedListeners: Array<(rows: AutomationSlot[]) => void> = [];

  /**
   * Hears every slot row this store deleted, after the delete: released, expired, or cleared
   * as lapsed. A run's claims go with its lease row in the database; the claims service listens
   * here to tell the screens.
   */
  onEnded(listener: (rows: AutomationSlot[]) => void): void {
    this.endedListeners.push(listener);
  }

  /**
   * Count leases, including leases from earlier versions of this workflow. A continued run
   * may still be taking its sessions before its row exists. Its temporary association with
   * the workflow shares the lease's holder, renewal and release. Count each lease only once.
   *
   * ⚠ A SESSION A RUN OPENED COUNTS FOR AS LONG AS IT IS REMEMBERED (`opened-session.ts`), whether or not a run still holds it. Counted
   * by its lease alone, every failure would leave one behind and the next run open another, up to the most a host takes.
   */
  async fullPickHosts(limit: PickLimit, hostId?: string, within?: EntityManager): Promise<Map<string, PickFull>> {
    const slots = within?.getRepository(AutomationSlot) ?? this.slots;
    const now = new Date(this.now());
    const leased = slots.createQueryBuilder("slot")
      .leftJoin("workflow_runs", "run", 'run.id = slot.runId')
      .leftJoin(AutomationSlot, "carried", "carried.holderId = slot.holderId AND carried.resource = :prefix || slot.holderId", {
        prefix: `carried:${limit.workflowId}:`,
      })
      .where("slot.kind = 'lease' AND slot.expiresAt > :now", { now })
      .andWhere('("run"."workflowId" = :workflowId OR carried.id IS NOT NULL)', { workflowId: limit.workflowId })
      .select("slot.hostId", "hostId").addSelect("slot.resource", "resource");
    const opened = slots.createQueryBuilder("slot")
      .innerJoin("workflow_runs", "run", 'run.id = slot.runId')
      .leftJoin(AutomationSlot, "asking", "asking.hostId = slot.hostId AND asking.runId = slot.runId AND asking.resource LIKE 'opening:%' AND asking.expiresAt > :now", { now })
      .where("slot.kind = 'flow' AND slot.resource LIKE 'opened:%' AND slot.expiresAt > :now", { now })
      .andWhere('"run"."workflowId" = :workflowId', { workflowId: limit.workflowId })
      .select("slot.hostId", "hostId").addSelect("slot.resource", "resource").addSelect("asking.resource", "asking");
    if (hostId !== undefined) for (const query of [leased, opened]) query.andWhere("slot.hostId = :hostId", { hostId });
    const leases = await leased.getRawMany<{ hostId: string; resource: string }>();
    const taken = new Set(leases.map(({ resource }) => resource));
    const held = new Map<string, number>();
    const left = new Map<string, number>();
    const count = (of: Map<string, number>, id: string): unknown => of.set(id, (of.get(id) ?? 0) + 1);
    for (const lease of leases) count(held, lease.hostId);
    for (const row of await opened.getRawMany<{ hostId: string; resource: string; asking: string | null }>()) {
      const session = readOpenedResource(row.resource);
      if (!session || limit.own?.includes(session.name)) continue;
      // One a run holds is counted by its lease.
      if (session.sessionKey !== null && taken.has(leaseResource(row.hostId, "native", session.sessionKey))) continue;
      count(row.asking === openingResource(row.hostId) ? held : left, row.hostId);
    }
    const full = new Map<string, PickFull>();
    for (const id of new Set([...held.keys(), ...left.keys()])) {
      const used = held.get(id) ?? 0;
      if (used >= limit.maxPerHost) full.set(id, "held");
      else if (used + (left.get(id) ?? 0) >= limit.maxPerHost) full.set(id, "left");
    }
    return full;
  }

  /**
   * Takes all of `claims`, or none. With `limit` and `ai` the numbers are counted in the same transaction: refused with
   * `SESSION_HOST_LIMIT` and `AI_BUSY`. The AI's place goes to the first claim's holder.
   *
   * ⚠ THE AI'S LOCK COMES FIRST, THEN THE HOST'S, THEN THE ROWS, and no claim takes two AIs' locks: so no two wait for each other. An
   * AI's places are on many hosts, and only its own lock makes the counts of two servers take turns.
   */
  async claim(claims: SlotClaim[], limit?: PickLimit, ai?: AiPlace): Promise<boolean> {
    if (claims.length === 0) return true;
    const resources = claims.map((claim) => claim.resource);
    const lapsed = await this.slots.find({ where: { resource: In(resources), expiresAt: LessThan(new Date(this.now())) } });
    if (lapsed.length > 0) {
      await this.slots.delete({ id: In(lapsed.map((slot) => slot.id)) });
      this.ended(lapsed, "expired");
    }
    try {
      await this.dataSource.transaction(async (manager) => {
        const place = ai ? await this.freePlace(manager, ai, claims[0]!.runId) : null;
        if (limit) {
          const lease = claims[0]!;
          // SQLite serializes writers. On PostgreSQL, different sessions on the same host
          // must also take turns between counting and inserting, even across API processes.
          if (manager.connection.options.type === "postgres") {
            await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`pick:${limit.workflowId}:${lease.hostId}`]);
          }
          if ((await this.fullPickHosts(limit, lease.hostId, manager)).has(lease.hostId)) {
            throw new AppException("SESSION_HOST_LIMIT", "This workflow holds its limit of sessions on this host", 409);
          }
          if (limit.carrying) {
            const { organizationId, hostId, holderId, expiresAt } = lease;
            await manager.insert(AutomationSlot, {
              resource: `carried:${limit.workflowId}:${holderId}`, organizationId, hostId, holderId, expiresAt, kind: "flow",
            });
          }
        }
        const { organizationId, hostId, holderId, ownerId, runId, expiresAt } = claims[0]!;
        const places: SlotClaim[] = place === null ? [] : [{ resource: place, organizationId, hostId, kind: "flow", holderId, ownerId: ownerId ?? null, runId: runId ?? null, expiresAt }];
        for (const claim of [...claims, ...places]) {
          await manager.insert(AutomationSlot, {
            ...(claim.id ? { id: claim.id } : {}),
            resource: claim.resource,
            organizationId: claim.organizationId,
            hostId: claim.hostId,
            kind: claim.kind,
            holderId: claim.holderId,
            ownerId: claim.ownerId ?? null,
            runId: claim.runId ?? null,
            sessionCreatedAt: claim.sessionCreatedAt ?? null,
            runTags: null,
            expiresAt: claim.expiresAt,
            intervenedAt: null,
            grants: null,
            intervenedBy: null,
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

  /** Gives the holder `holderId` a place of an AI: the one its run has, or a free one. False when all are taken. */
  async claimAi(ai: AiPlace, holder: Omit<SlotClaim, "resource" | "kind">): Promise<boolean> {
    try {
      await this.dataSource.transaction(async (manager) => {
        const resource = await this.freePlace(manager, ai, holder.runId);
        await manager.insert(AutomationSlot, { ...holder, resource, kind: "flow", createdAt: new Date(this.now()) });
      });
      return true;
    } catch (error: unknown) {
      if (error instanceof AppException && error.code === "AI_BUSY") return false;
      throw error;
    }
  }

  /** The name of a new row among the places of an AI for `runId`, for the transaction of `manager`, which alone gives one out until it ends. */
  private async freePlace(manager: EntityManager, { aiId, max, instead }: AiPlace, runId: string | null | undefined): Promise<string> {
    if (manager.connection.options.type === "postgres") await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`ai:${aiId}`]);
    const slots = manager.getRepository(AutomationSlot);
    if (instead !== undefined) await slots.delete({ holderId: instead, resource: Like("ai:%") });
    await slots.delete({ resource: Like(`${aiPlaces(aiId)}%`), expiresAt: LessThanOrEqual(new Date(this.now())) });
    const rows = await slots.find({ where: { resource: Like(`${aiPlaces(aiId)}%`) }, select: { id: true, resource: true, runId: true, holderId: true } });
    const taken = new Set(rows.map(({ resource }) => resource));
    const users = aiUsers(rows);
    if (max !== null && users.size >= max && !(runId && users.has(runId))) throw new AppException("AI_BUSY", "Every place of this AI is taken", 409);
    let number = 0;
    while (taken.has(`${aiPlaces(aiId)}${number}`)) number++;
    return `${aiPlaces(aiId)}${number}`;
  }

  /** The live rows whose resource begins with `prefix`, in one scope when it is named. ⚠ `prefix` is never a caller's text: `%` and `_` in it match anything. */
  async beginning(prefix: string, organizationId?: string): Promise<AutomationSlot[]> {
    return this.slots.find({ where: { resource: Like(`${prefix}%`), expiresAt: MoreThan(new Date(this.now())), ...(organizationId === undefined ? {} : { organizationId }) }, order: { createdAt: "ASC" } });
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

  /**
   * The slots a holder had, released; returns their resources so the next waiter can be woken.
   *
   * ⚠ NOT A JOB'S. Its step is its holder and can end before the job does: that row says the job may still run, and
   * goes by its own id when the host says it is gone (`releaseClaim`).
   */
  async release(holderId: string): Promise<string[]> {
    const held = await this.slots.find({ where: { holderId, kind: Not("job") } });
    if (held.length === 0) return [];
    await this.slots.delete({ id: In(held.map((slot) => slot.id)) });
    this.ended(held, "released");
    return held.map((slot) => slot.resource);
  }

  /** Gives one claim back, and no other its holder has taken since. Returns its resource, or nothing when it was gone already. */
  async releaseClaim(id: string): Promise<string[]> {
    const held = await this.slots.find({ where: { id } });
    if (held.length === 0 || !(await this.slots.delete({ id })).affected) return [];
    this.ended(held, "released");
    return held.map((slot) => slot.resource);
  }

  /**
   * Gives one claim back in the transaction that writes what came of it (`write`): both are done or neither, and of two that do this
   * at once the second finds the claim gone and writes nothing. Returns its resource; nothing when `write` says false, and the claim
   * stays; null when the claim was gone already, and `write` was not called.
   * ⚠ `write` uses only the manager it is given.
   */
  async releaseWith(id: string, write: (manager: EntityManager) => Promise<boolean>): Promise<string[] | null> {
    const postgres = this.dataSource.options.type === "postgres";
    const work = async (manager: EntityManager): Promise<AutomationSlot | false | null> => {
      const slots = manager.getRepository(AutomationSlot);
      // SQLite has one connection, which the transaction has for itself.
      const held = await slots.findOne({ where: { id }, ...(postgres ? { lock: { mode: "pessimistic_write" as const } } : {}) });
      if (!held) return null;
      if (!(await write(manager))) return false;
      await slots.delete({ id });
      return held;
    };
    // READ COMMITTED by name: who waited for the row must see that its last holder took it away.
    const given = await (postgres ? this.dataSource.transaction("READ COMMITTED", work) : this.dataSource.transaction(work));
    if (!given) return given === null ? null : [];
    this.ended([given], "released");
    return [given.resource];
  }

  /** Whether one of `resources` can be taken now: nobody holds it, or only a claim past its time, which the next one clears (`claim`). */
  async anyFree(resources: readonly string[]): Promise<boolean> {
    return (await this.slots.count({ where: { resource: In([...resources]), expiresAt: MoreThanOrEqual(new Date(this.now())) } })) < resources.length;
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

  /** The live leases one workflow run holds. */
  async leasesOfRun(organizationId: string, runId: string): Promise<AutomationSlot[]> {
    const rows = await this.slots.find({ where: { organizationId, runId, kind: "lease" } });
    return rows.filter((slot) => slot.expiresAt.getTime() > this.now());
  }

  /** Live slots of one kind on these hosts. */
  async forHosts(hostIds: string[], kind: SlotKind): Promise<AutomationSlot[]> {
    if (hostIds.length === 0) return [];
    const rows = await this.slots.find({ where: { hostId: In(hostIds), kind } });
    return rows.filter((slot) => slot.expiresAt.getTime() > this.now());
  }

  /**
   * Every row of one kind, on one host when it is named; `within`: as that transaction sees them.
   * ⚠ ALSO THOSE PAST THEIR TIME: a job's row says that it may still run.
   */
  async ofKind(kind: SlotKind, hostId?: string, within?: EntityManager): Promise<AutomationSlot[]> {
    return (within?.getRepository(AutomationSlot) ?? this.slots).find({ where: { kind, ...(hostId !== undefined ? { hostId } : {}) }, order: { createdAt: "ASC" } });
  }

  /**
   * Records typing at `at` and what it was (`by`), moving `intervenedAt` forward only.
   * `stopped` when the lease had been taking dispatches, `later` when it was already
   * stopped and this typing is newer, null when nothing changed.
   */
  async markIntervened(id: string, at: Date, by: InterventionBasis | null = null): Promise<"stopped" | "later" | null> {
    const fresh = await this.slots.update({ id, intervenedAt: IsNull() }, { intervenedAt: at, intervenedBy: by });
    if (fresh.affected) return "stopped";
    return (await this.slots.update({ id, intervenedAt: LessThan(at) }, { intervenedAt: at, intervenedBy: by })).affected ? "later" : null;
  }

  /**
   * Clears an intervention whose typing is no later than `before` and remembers `seen` as
   * acknowledged. Conditional, so typing recorded meanwhile keeps the lease stopped.
   */
  async acknowledge(id: string, before: Date, seen: Date): Promise<boolean> {
    return Boolean((await this.slots.update({ id, intervenedAt: LessThan(before) }, { intervenedAt: null, intervenedBy: null, acknowledgedAt: seen })).affected);
  }

  /** Keeps when the session a lease holds was created, for one taken before its host said it; never another time over one. */
  async learnSession(id: string, createdAt: number): Promise<void> {
    await this.slots.update({ id, sessionCreatedAt: IsNull() }, { sessionCreatedAt: createdAt });
  }

  /** Gives a claim another name. True for the one caller that did: false when there is none by the old one (any more). */
  async rename(resource: string, to: string): Promise<boolean> {
    return Boolean((await this.slots.update({ resource }, { resource: to })).affected);
  }

  async extend(holderId: string, expiresAt: Date): Promise<void> {
    await this.slots.update({ holderId }, { expiresAt });
  }

  /** Expired slots, removed; the sweeper decides what their holders' rows become. */
  async expire(): Promise<AutomationSlot[]> {
    const expired = await this.slots.find({ where: { expiresAt: LessThan(new Date(this.now())) } });
    if (expired.length > 0) {
      await this.slots.delete({ id: In(expired.map((slot) => slot.id)) });
      this.ended(expired, "expired");
    }
    return expired;
  }

  /**
   * Adds `names` to the grants of the live lease `holderId` holds, for `runId`, as `by` decided.
   *
   * ⚠ THE ONLY WRITER OF `grants`. A workflow's approval calls it when a person chose an option
   * that grants something; no route, tool or command does. Nothing removes a grant: it ends
   * when its lease row goes, and with a holder that is not the one it was attached for.
   */
  async attachGrants(holderId: string, add: { runId: string; names: readonly string[]; by: { id: string; name: string } }): Promise<GrantAttach> {
    const slot = await this.byHolder(holderId, "lease");
    if (!slot) return { ok: false, code: "GRANT_NO_LEASE", message: "The run holds no lease on this session now, so there is nothing to grant to" };
    const held = liveGrants(slot);
    const added = [...new Set(add.names)].filter((name) => !held.includes(name));
    const names = [...held, ...added];
    if (names.length > LEASE_GRANT_LIMIT) {
      return { ok: false, code: "GRANT_LIMIT_REACHED", message: `A lease holds at most ${LEASE_GRANT_LIMIT} permissions` };
    }
    if (added.length === 0) return { ok: true, added, names };
    const before = slot.grants && slot.grants.holderId === holderId ? slot.grants.by : [];
    const by = before.some((person) => person.id === add.by.id) ? before : [...before, { id: add.by.id, name: cutText(add.by.name, 255).text }];
    const grants: LeaseGrants = { holderId, runId: add.runId, names, by };
    // Conditional on the holder and on the lease still standing, so a row released or taken
    // over between the read and this write gains nothing.
    const moved = await this.slots.update({ id: slot.id, holderId, kind: "lease", expiresAt: MoreThan(new Date(this.now())) }, { grants });
    if (!moved.affected) return { ok: false, code: "GRANT_NO_LEASE", message: "The lease on this session ended before the permission could be attached" };
    return { ok: true, added, names };
  }

  /**
   * Replaces the tags a run shows on the session its live lease `holderId` holds (an empty list
   * clears them). Conditional on the holder and on the lease still standing, so a row released or
   * taken over between the read and this write gains nothing. False when no lease stands.
   */
  async setRunTags(holderId: string, runId: string, tags: readonly string[]): Promise<boolean> {
    const moved = await this.slots.update(
      { holderId, kind: "lease", runId, expiresAt: MoreThan(new Date(this.now())) },
      { runTags: tags.length > 0 ? [...tags] : null },
    );
    return Boolean(moved.affected);
  }

  /** The grants the live lease on `resource` holds now; empty when there is none. */
  async grantsOn(resource: string): Promise<{ organizationId: string; names: string[] } | null> {
    const slot = await this.holder(resource);
    if (!slot || slot.kind !== "lease") return null;
    return { organizationId: slot.organizationId, names: liveGrants(slot) };
  }

  private ended(rows: AutomationSlot[], reason: "released" | "expired"): void {
    for (const row of rows) {
      const entry = grantEndedAudit(row, reason);
      if (entry) this.audit(entry);
    }
    for (const listener of this.endedListeners) listener(rows);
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
