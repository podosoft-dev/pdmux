import { createHash } from "node:crypto";
import { cutText, SECRET_REQUEST_LIMITS, type SecretRequestChoices, type SecretRequestKind, type SecretRequestState, type SecretRequestStored, type SecretRequestView } from "@pdmux/core";
import { SECRETS_NOT_ASKED_FOR } from "@pdmux/mcp";
import type { JobQueue } from "@podosoft/podokit-runtime";
import { IsNull, LessThanOrEqual, MoreThan, type DataSource, type EntityManager } from "typeorm";
import { z } from "zod";

import { AppException } from "../common/app-exception";
import { isDatabaseUnavailable } from "../database/database";
import { rowLock } from "../database/row-lock";
import type { HeldPermission } from "../key-permissions/key-permissions.service";
import { ProductLogger } from "../logging/product-logger";
import type { AskedPlace, NeededPermission, PlaceNow, SecretAsk, SecretRequestPlace, StoredPlace, WrittenPlace } from "./secret-request-place";
import { SecretRequest } from "./secret-request.entity";

const logger = new ProductLogger("SecretRequests");

/**
 * Requests of an AI for a secret value, which a person enters on a page of pdmux (docs/CONTRACTS.md C12).
 *
 * - ⚠ A VALUE LEAVES THIS CLASS TO THE PLACE IT IS FOR AND NOWHERE ELSE: not to an answer, an error, an audit row, a log
 *   line or the table. An error that is not one of the product's own refusals is answered and logged without its words.
 * - ⚠ WHAT A KIND MAKES FOR THE PERSON TO SEE is in the answer to their own request, once, and nowhere else either.
 * - ⚠ THE PERSON WHOSE KEY ASKED, NOT THE ORGANIZATION, decides who sees and answers a request.
 * - What a kind is about is its own (`SecretRequestPlace`); everything else is here, once.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
export const SECRET_REQUESTS_SWEEP_JOB = "pdmux.secret-requests.sweep";
/** More often than daily: a server that is restarted every day would never come to a daily one. */
const SWEEP_EVERY_MS = 60 * MINUTE_MS;

/** The key that asks or asked. */
export interface AskingKey {
  credential: "api-key" | "mcp-token";
  keyId: string;
  keyName: string;
  userId: string;
  organizationId: string;
}

export interface SecretRequestsDependencies {
  db: DataSource;
  places: readonly SecretRequestPlace[];
  /** Whether this very key still works in that organization with the admin tier. ⚠ Read now, never from a cache. */
  keyWorks: (key: Pick<AskingKey, "credential" | "keyId" | "userId" | "organizationId">) => Promise<boolean>;
  /** The extra permissions of a key that `keyWorks`. ⚠ Read now, never from a cache. `require` refuses and records the refusal. */
  permissions: {
    require: (key: AskingKey, needs: NeededPermission) => Promise<HeldPermission>;
    holds: (key: AskingKey, permission: NeededPermission["permission"]) => Promise<boolean>;
  };
  /** Refuses who may not change that organization's fleet at this moment (`FLEET_ADMIN_REQUIRED`). ⚠ Read now. */
  assertMayManage: (userId: string, organizationId: string) => Promise<void>;
  organizationName: (organizationId: string) => Promise<string | null>;
  now?: () => number;
}

export interface SecretRequestMade extends AskedPlace {
  id: string;
  kind: SecretRequestKind;
  expiresAt: Date;
  /** The extra permission the key used, for the audit row. */
  used: HeldPermission | null;
}

export interface SecretRequestStatus {
  id: string;
  kind: string;
  state: SecretRequestState;
  target: { type: string; name: string };
  address: string | null;
  expiresAt: string;
  endedAt: string | null;
}

/** What the audit log says of a request. ⚠ Nothing about the value, not even what was wrong with it. */
export interface SecretRequestAudit {
  type: string;
  id?: string;
  label: string;
  metadata: Record<string, unknown>;
}

export type RecordSecretRequest = (action: "secret-request.store" | "secret-request.refuse", target: SecretRequestAudit) => Promise<void>;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const input = z.strictObject({ values: z.record(z.string(), z.string()), digest: z.string(), addressConfirmed: z.boolean().optional() });
/** To ask what can be chosen, which stores nothing. */
const asking = input.pick({ values: true });

const notFound = (): AppException => new AppException("SECRET_REQUEST_NOT_FOUND", "This request does not exist, or it is another account's", 404);
const closed = (state: SecretRequestState): AppException => new AppException("SECRET_REQUEST_CLOSED", "This request takes no value any more; the AI has to ask again", 409, { state });

/** The same text for the same values, whatever order their keys have. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([one], [other]) => (one < other ? -1 : 1)).map(([key, inner]) => [key, canonical(inner)]));
}

/**
 * Stands for what the page shows of where the value goes and what becomes of it. ⚠ ONLY OF WHAT THE VIEW ANSWERS ANYWAY, so it
 * tells nobody anything: nothing secret, and no mark of something secret, goes into it.
 */
function digestOf({ kind, address, targetType, targetId, targetName, organizationId }: SecretRequest, { addressCheck, replaces, fields, detail }: PlaceNow): string {
  // Neither the hosts nor the assignments come in an order of their own.
  const sorted = (list: readonly unknown[]): string[] => list.map((one) => JSON.stringify(canonical(one))).sort();
  const shown = detail.kind === "host-credential" ? { ...detail, hosts: sorted(detail.hosts), credential: { ...detail.credential, targets: sorted(detail.credential.targets) } } : detail;
  const all = { kind, address, target: [targetType, targetId, targetName], organizationId, addressCheck, replaces, fields, detail: shown };
  return createHash("sha256").update(JSON.stringify(canonical(all))).digest("hex");
}

const changed = (): AppException =>
  new AppException("SECRET_REQUEST_CHANGED", "This request is not as it was shown any more. Read it again and look before you enter the value", 409);

/** What was sent for exactly these fields. ⚠ NOTHING OF THE BODY IN THE REFUSAL, its field names included: a value may be anywhere in it. */
function entered<Shape extends typeof input | typeof asking>(shape: Shape, body: unknown, names: readonly string[]): z.infer<Shape> {
  const parsed = shape.safeParse(body);
  const values = parsed.data?.values ?? {};
  if (!parsed.success || Object.keys(values).length !== names.length || !names.every((name) => Object.hasOwn(values, name))) {
    const digest = "digest" in shape.shape ? ", and digest as the request had it when it was shown" : "";
    throw new AppException("VALIDATION_ERROR", `Send JSON with values ${names.length > 0 ? `for ${names.join(", ")}` : "{}"}${digest}`, 400);
  }
  return parsed.data as z.infer<Shape>;
}

/** Anything but the product's own refusals, without its words: they may name what was written. */
async function plainly<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppException || isDatabaseUnavailable(error)) throw error;
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    logger.error(`A secret request failed (${String(name ?? "no name")}, ${String(code ?? "no code")})`);
    throw new AppException("INTERNAL_ERROR", "Internal server error", 500);
  }
}

export class SecretRequestsService {
  private readonly places: ReadonlyMap<string, SecretRequestPlace>;

  constructor(private readonly deps: SecretRequestsDependencies) {
    this.places = new Map(deps.places.map((place) => [place.kind, place]));
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get postgres(): boolean {
    return this.deps.db.options.type === "postgres";
  }

  private place(kind: string): SecretRequestPlace {
    const place = this.places.get(kind);
    if (!place) throw new AppException("SECRET_KIND_UNKNOWN", `A value can be asked for: ${[...this.places.keys()].join(", ")}. ${SECRETS_NOT_ASKED_FOR}`, 400);
    return place;
  }

  // ---------------------------------------------------------------- the AI

  /** Asks a person for a value. A request that waits for the same place ends. */
  async ask(key: AskingKey, { kind, ...asked }: SecretAsk & { kind: string }): Promise<SecretRequestMade> {
    return plainly(async () => {
      const place = this.place(kind);
      await this.assertPerson(place, key);
      if (!(await this.deps.keyWorks(key))) throw new AppException("API_KEY_FORBIDDEN", "Only a key of the admin tier asks for a secret value", 403);
      const used = place.needs ? await this.deps.permissions.require(key, place.needs) : null;
      const found = await place.ask(key.organizationId, asked);
      const row = await this.deps.db.transaction(async (manager) => {
        const { organizationId, credential, keyId, userId } = key;
        await this.takeTurn(manager, `key:${keyId}`);
        await this.takeTurn(manager, `place:${organizationId} ${kind} ${found.slot}`);
        const rows = manager.getRepository(SecretRequest);
        const now = new Date(this.now());
        await this.assertWithinLimits(manager, key, kind, found.slot, now);
        const open = await rows.findOneBy({ organizationId, kind, slot: found.slot, endedAt: IsNull() });
        if (open) {
          const late = open.expiresAt <= now;
          await rows.update({ id: open.id, endedAt: IsNull() }, { endedAt: late ? open.expiresAt : now, outcome: late ? "expired" : "replaced" });
        }
        return rows.save(rows.create({
          organizationId, userId, credential, keyId, keyName: cutText(key.keyName, 128), kind, slot: found.slot,
          targetType: found.target.type, targetId: found.target.id, targetName: found.target.name, address: found.address, settings: found.settings,
          createdAt: now, expiresAt: new Date(now.getTime() + SECRET_REQUEST_LIMITS.minutes * MINUTE_MS), endedAt: null, outcome: null,
        }));
      });
      return { ...found, id: row.id, kind: place.kind, expiresAt: row.expiresAt, used };
    });
  }

  /** ⚠ THE KEY'S LOCK BEFORE THE PLACE'S, always, so that two callers never wait for each other. SQLite has one writer anyway. */
  private async takeTurn(manager: EntityManager, name: string): Promise<void> {
    if (this.postgres) await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`secret-request:${name}`]);
  }

  private async assertWithinLimits(manager: EntityManager, { keyId }: AskingKey, kind: string, slot: string, now: Date): Promise<void> {
    const rows = manager.getRepository(SecretRequest);
    const { waiting, kept, keptDays } = SECRET_REQUEST_LIMITS;
    const refuse = (limit: number, message: string, again: Date): AppException =>
      new AppException("SECRET_REQUEST_LIMIT", `${message} A person can still enter the value in the settings`, 429, { limit, again: again.toISOString() });
    const lately = await rows.find({ where: { keyId, createdAt: MoreThan(new Date(now.getTime() - keptDays * DAY_MS)) }, order: { createdAt: "ASC" } });
    if (lately.length >= kept) {
      throw refuse(kept, `This key asked ${lately.length} times within ${keptDays} days, and ${kept} is the most.`, new Date(lately[lately.length - kept]!.createdAt.getTime() + keptDays * DAY_MS));
    }
    // The one this request takes the place of does not count.
    const open = lately.filter((row) => row.endedAt === null && row.expiresAt > now && !(row.kind === kind && row.slot === slot));
    if (open.length >= waiting) throw refuse(waiting, `${open.length} requests of this key wait for a person, and ${waiting} is the most.`, open[0]!.expiresAt);
  }

  /**
   * How a request stands, for any key of the person whose key asked, in the same organization. ⚠ Of a kind that needs an
   * extra permission, another key has to hold that too: what there is of that kind is not every key's to know.
   */
  async status(key: AskingKey, id: string): Promise<SecretRequestStatus> {
    return plainly(async () => {
      const { userId, organizationId } = key;
      const row = UUID.test(id) ? await this.deps.db.getRepository(SecretRequest).findOneBy({ id, userId, organizationId }) : null;
      if (!row) throw notFound();
      const { needs } = this.place(row.kind);
      if (needs && key.keyId !== row.keyId && !(await this.deps.permissions.holds(key, needs.permission))) throw notFound();
      return {
        id: row.id, kind: row.kind, state: await this.stateOf(row), target: { type: row.targetType, name: row.targetName }, address: row.address,
        expiresAt: row.expiresAt.toISOString(), endedAt: row.endedAt?.toISOString() ?? null,
      };
    });
  }

  private async stateOf(row: SecretRequest, seen?: PlaceNow): Promise<SecretRequestState> {
    if (row.endedAt) return endOf(row);
    if (!(await this.stands(row))) return "key-unusable";
    const { state } = seen ?? (await this.place(row.kind).look(row));
    if (state !== "waiting") {
      // ⚠ WHAT CHANGED THE PLACE MAY BE THIS VERY REQUEST, stored since its row was read: then it is stored, and the row says so.
      const now = await this.find(row.id);
      if (!now?.endedAt) return state;
      Object.assign(row, now);
      return endOf(row);
    }
    return row.expiresAt.getTime() <= this.now() ? "expired" : "waiting";
  }

  /** Whether the key that asked still works, and its person may still do what it asked for. */
  private async stands(row: SecretRequest): Promise<boolean> {
    const place = this.place(row.kind);
    try {
      await this.assertPerson(place, row);
    } catch (error) {
      if (error instanceof AppException && error.statusCode === 403) return false;
      throw error;
    }
    const { keyId, keyName, userId, organizationId } = row;
    const key: AskingKey = { credential: row.credential === "mcp-token" ? "mcp-token" : "api-key", keyId, keyName, userId, organizationId };
    if (!(await this.deps.keyWorks(key))) return false;
    return !place.needs || this.deps.permissions.holds(key, place.needs.permission);
  }

  /** ⚠ EVERY STEP OF EVERY KIND ASKS HERE whether the person may: the fleet's administrator, and what the kind asks beyond. */
  private async assertPerson(place: SecretRequestPlace, { userId, organizationId }: Pick<SecretRequest, "userId" | "organizationId">): Promise<void> {
    await this.deps.assertMayManage(userId, organizationId);
    await place.assertMay?.({ userId, organizationId });
  }

  // ---------------------------------------------------------------- the person

  /** `userId` signed in as themselves, which the route judged. */
  async view(userId: string, id: string): Promise<SecretRequestView> {
    return plainly(async () => {
      const row = await this.find(id);
      if (row?.userId !== userId) throw notFound();
      const place = this.place(row.kind);
      await this.assertPerson(place, row);
      const seen = await place.look(row);
      const personal = row.organizationId.startsWith("personal:");
      return {
        id: row.id, kind: place.kind, state: await this.stateOf(row, seen),
        address: row.address, addressCheck: seen.addressCheck,
        target: { type: row.targetType, id: row.targetId, name: row.targetName },
        replaces: row.endedAt === null && seen.replaces, fields: seen.fields, detail: seen.detail, digest: digestOf(row, seen),
        requestedBy: { keyName: row.keyName },
        organization: personal ? null : { id: row.organizationId, name: (await this.deps.organizationName(row.organizationId)) ?? row.organizationId },
        createdAt: row.createdAt.toISOString(), expiresAt: row.expiresAt.toISOString(), endedAt: row.endedAt?.toISOString() ?? null,
      };
    });
  }

  /** Stores what the person entered and ends the request, or does neither. Each refusal of a request that exists is recorded. */
  async store(userId: string, id: string, body: unknown, record: RecordSecretRequest): Promise<SecretRequestStored> {
    return this.answering(id, record, async (row) => {
      const { written: { replaced, targetId, about, webhook }, storedAt } = await this.storeFor(userId, row, body);
      await record("secret-request.store", auditOf({ ...row, targetId: targetId ?? row.targetId }, { ...about, replaced }));
      return { id: row.id, state: "stored", replaced, storedAt: storedAt.toISOString(), ...(webhook ? { webhook } : {}) };
    });
  }

  /** What the person can choose, with the value they entered. Stores nothing and ends nothing. */
  async choices(userId: string, id: string, body: unknown, record: RecordSecretRequest): Promise<SecretRequestChoices> {
    return this.answering(id, record, async (row) => {
      const { place } = await this.waiting(userId, row);
      if (!place.choices) throw new AppException("VALIDATION_ERROR", "There is nothing to choose for this request", 400);
      const { from, of } = place.choices;
      return of(entered(asking, body, [from]).values[from]!);
    });
  }

  /** Runs what the person asked of a request that exists, and records why it was refused. */
  private async answering<T>(id: string, record: RecordSecretRequest, work: (row: SecretRequest) => Promise<T>): Promise<T> {
    return plainly(async () => {
      const row = await this.find(id);
      if (!row) throw notFound();
      try {
        return await work(row);
      } catch (error) {
        if (error instanceof AppException) await record("secret-request.refuse", auditOf(row, refusalOf(error)));
        throw error;
      }
    });
  }

  /** The request's kind and place, for the person it is for and while it takes a value. */
  private async waiting(userId: string, row: SecretRequest): Promise<{ place: SecretRequestPlace; seen: PlaceNow }> {
    if (row.userId !== userId) throw notFound();
    const place = this.place(row.kind);
    await this.assertPerson(place, row);
    const seen = await place.look(row);
    const state = await this.stateOf(row, seen);
    if (state !== "waiting") throw closed(state);
    return { place, seen };
  }

  /** Refuses a value for a place that is not as the person was shown it. */
  private async assertAsShown(row: SecretRequest, now: PlaceNow, digest: string): Promise<void> {
    const state = await this.stateOf(row, now);
    if (state !== "waiting") throw closed(state);
    if (digestOf(row, now) === digest) return;
    // As in `stateOf`: what changed the place may be this very request.
    const kept = await this.find(row.id);
    throw kept?.endedAt ? closed(endOf(kept)) : changed();
  }

  private async storeFor(userId: string, row: SecretRequest, body: unknown): Promise<{ written: StoredPlace; storedAt: Date }> {
    const { place, seen } = await this.waiting(userId, row);
    const { values, digest, addressConfirmed } = entered(input, body, seen.fields.map(({ name }) => name));
    await this.assertAsShown(row, seen, digest);
    if (seen.addressCheck === "not-official" && addressConfirmed !== true) {
      throw new AppException("SECRET_REQUEST_ADDRESS_UNCONFIRMED", "This is not the service's own address. Say that it is right before the value is stored", 409);
    }
    // ⚠ ONCE MORE WHERE NOTHING CHANGES IT ANY MORE: judging the value may take a while, and what the page shows is more than `take` judges.
    const store = async (): Promise<{ written: StoredPlace; storedAt: Date }> => {
      if (place.holding) await this.assertAsShown(row, await place.look(row), digest);
      const write = await place.take(row, values);
      return this.writeFor(row, async (manager) => {
        if (!place.holding) {
          const now = await place.look(row, manager);
          if (now.state !== "waiting") throw closed(now.state);
          if (digestOf(row, now) !== digest) throw changed();
        }
        return write(manager);
      });
    };
    const done = await (place.holding ? place.holding(row, store) : store());
    done.written.after?.();
    return done;
  }

  private async writeFor(row: SecretRequest, write: (manager: EntityManager) => Promise<WrittenPlace>): Promise<{ written: StoredPlace; storedAt: Date }> {
    // Judging the value may have taken a while, with another server asked: whether the key and its person still may is asked once more.
    if (!(await this.stands(row))) throw closed("key-unusable");
    return this.deps.db.transaction(async (manager) => {
      const rows = manager.getRepository(SecretRequest);
      // ⚠ THE REQUEST'S ROW FIRST AND HELD TO THE END: of two values at the same time the second one waits here and finds it ended.
      const held = await rows.findOne({ where: { id: row.id }, ...rowLock(manager) });
      const storedAt = new Date(this.now());
      if (!held) throw notFound();
      if (held.endedAt) throw closed(endOf(held));
      if (held.expiresAt <= storedAt) throw closed("expired");
      const written = await write(manager);
      if (written.state !== "stored") throw closed(written.state);
      await rows.update({ id: row.id }, { endedAt: storedAt, outcome: "stored", ...(written.targetId ? { targetId: written.targetId } : {}) });
      return { written, storedAt };
    });
  }

  private async find(id: string): Promise<SecretRequest | null> {
    return UUID.test(id) ? this.deps.db.getRepository(SecretRequest).findOneBy({ id }) : null;
  }

  // ---------------------------------------------------------------- cleaning

  start(queue: Pick<JobQueue, "process" | "schedule">): void {
    void queue.process(SECRET_REQUESTS_SWEEP_JOB, () => this.sweep());
    void queue.schedule(SECRET_REQUESTS_SWEEP_JOB, SECRET_REQUESTS_SWEEP_JOB, {}, { everyMs: SWEEP_EVERY_MS }).catch(() => undefined);
  }

  /** Removes what ended, or ran out, `keptDays` ago. */
  async sweep(): Promise<void> {
    const before = LessThanOrEqual(new Date(this.now() - SECRET_REQUEST_LIMITS.keptDays * DAY_MS));
    await this.deps.db.getRepository(SecretRequest).delete([{ endedAt: before }, { expiresAt: before }]);
  }
}

function endOf({ outcome }: SecretRequest): "stored" | "replaced" | "expired" {
  return outcome === "stored" || outcome === "replaced" ? outcome : "expired";
}

function auditOf(row: SecretRequest, more: Record<string, unknown>): SecretRequestAudit {
  return {
    type: row.targetType, ...(row.targetId ? { id: row.targetId } : {}), label: row.targetName,
    metadata: {
      requestId: row.id, kind: row.kind, ...row.settings, address: row.address, organizationId: row.organizationId,
      askedBy: { userId: row.userId, keyId: row.keyId, keyName: row.keyName }, ...more,
    },
  };
}

function refusalOf(error: AppException): Record<string, unknown> {
  const { state } = (error.details ?? {}) as { state?: unknown };
  return { code: error.code, ...(typeof state === "string" ? { state } : {}) };
}
