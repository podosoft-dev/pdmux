import { cutoff, expireConversations, sweepConversations } from "./retention";
import { isUUID } from "class-validator";
import { randomUUID } from "node:crypto";
import type { LocalConversation, MuxAsk, MuxSession } from "@pdmux/protocol";
import { In, IsNull, LessThan, MoreThan, type DataSource } from "typeorm";
import type { LocalCaller } from "../agents/agent-local.service";
import type { AuthSession } from "../auth/auth.service";
import { sessionKeyOf } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { recordAudit } from "../common/audit-text";
import { permissionAudit, type HeldPermission } from "../key-permissions/key-permissions.service";
import { assertStorable } from "../common/text-cut";
import type { AccessService } from "../fleet/access";
import { assertCanManageFleet, canManageFleet, resolveScopeId } from "../fleet/session-scope";
import { Host } from "../hosts/host.entity";
import { refusesAccess } from "../terminal/terminal-access";
import { Conversation, ConversationMessage, ConversationRetention } from "./conversation.entity";

type Target = Pick<Conversation, "hostId" | "backend" | "sessionKey" | "provider">;
type Registry = { isConnected(id: string): boolean; conversationAbility(id: string): boolean };
type Role = ConversationMessage["role"];
export interface Summary extends Target {
  id: string;
  hostLabel: string;
  name: string;
  connected: boolean;
  state: "idle" | "busy" | "waiting" | "draft" | "offline" | "ended" | "unknown";
  updatedAt: string;
  createdAt: string;
  ask?: MuxAsk;
  askId?: string;
  askKind?: string;
  lastRole?: Role;
  lastMessageId?: string;
}

type Last = Pick<ConversationMessage, "role" | "id" | "createdAt" | "conversationId">;
type Message = { id: string; role: Role; text: string; createdAt: string };
const missing = (): AppException => new AppException("CONVERSATION_NOT_FOUND", "Conversation not found", 404);
const connectedAlready = (): AppException => new AppException("CONVERSATION_CONNECTED", "A conversation is already connected", 409);
const PAGE = 100;
/** How often a key's reading of conversations is recorded, under one giving of the permission. */
const READ_RECORD_EVERY_MS = 86_400_000;

function reported(host: Host, target: Target): MuxSession | undefined {
  return host.lastHeartbeat?.sessions.find((item) => sessionKeyOf(item, target.backend) === target.sessionKey);
}

function matches(row: Conversation, current: MuxSession | undefined): boolean {
  const activity = current?.activity;
  const provider = activity?.profile ?? activity?.program;
  return current?.createdAt === row.sessionCreatedAt && (!provider || provider === row.provider)
    && (!row.cliId || !activity?.conversation || row.cliId === activity.conversation.id);
}

function stateOf(session: MuxSession | undefined): Summary["state"] {
  const state = session?.activity?.state;
  if (session?.activity?.ask) return "waiting";
  return state === "idle" || state === "busy" || state === "waiting" || state === "draft" ? state : "unknown";
}

export class ConversationService {
  constructor(
    private readonly db: DataSource,
    private readonly access: Pick<AccessService, "session" | "ownScope">,
    private readonly registry: Registry,
    private readonly now: () => number = Date.now,
  ) {}

  /** When each key's reading was last recorded, by key and giving of the permission. */
  private readonly read = new Map<string, number>();

  /** A key read conversations. ⚠ ONE ROW A DAY FOR A KEY, WITH NAMES ALONE: the list is polled, and no text is recorded. */
  async noteKeyRead(userId: string, key: { id: string; name: string | null }, used: HeldPermission): Promise<void> {
    const now = this.now();
    for (const [each, at] of this.read) if (now - at >= READ_RECORD_EVERY_MS) this.read.delete(each);
    // A permission taken back and given again is recorded anew: the row names the giving.
    const which = `${key.id}:${used.id}`;
    if (this.read.has(which)) return;
    this.read.set(which, now);
    await recordAudit({
      action: "conversation.read", actorId: userId, targetType: "api-key", targetId: key.id, targetLabel: key.name,
      metadata: { apiKey: key, ...permissionAudit(used) },
    });
  }

  private async days(organizationId: string): Promise<number> {
    return (await this.db.getRepository(ConversationRetention).findOneBy({ organizationId }))?.days ?? 30;
  }

  private async since(organizationId: string): Promise<Date> {
    return cutoff(this.now(), await this.days(organizationId));
  }

  async setRetention(session: AuthSession, days: number): Promise<{ retentionDays: number }> {
    assertCanManageFleet(session);
    const organizationId = resolveScopeId(session);
    await this.db.getRepository(ConversationRetention).upsert({ organizationId, days }, ["organizationId"]);
    await expireConversations(this.db, organizationId, await this.since(organizationId));
    return { retentionDays: days };
  }

  async sweep(): Promise<void> {
    await sweepConversations(this.db, this.now());
  }

  private async authorized(session: AuthSession, row: Conversation): Promise<Host> {
    // ⚠ WHAT THE CALLER DOES NOT REACH ANSWERS AS A CONVERSATION THAT IS NOT THERE, not as its host.
    const decision = await this.access.session(session, row.hostId, row.backend === "native" ? row.sessionKey : "", "operate")
      .catch((error: unknown) => { throw error instanceof AppException && error.statusCode === 404 ? missing() : error; });
    if (decision.homeScope !== row.organizationId) throw missing();
    const host = await this.db.getRepository(Host).findOneBy({ id: row.hostId, organizationId: row.organizationId });
    // A later grant on a replacement native session must not open its predecessor's history.
    if (!host || (decision.via === "team" && !matches(row, reported(host, row)))) throw missing();
    return host;
  }

  private async find(session: AuthSession, id: string): Promise<{ row: Conversation; host: Host }> {
    if (!isUUID(id)) throw missing();
    const row = await this.db.getRepository(Conversation).findOneBy({ id });
    if (!row) throw missing();
    return { row, host: await this.authorized(session, row) };
  }

  async list(session: AuthSession, sharedHosts: string[] = []): Promise<{ conversations: Summary[]; retentionDays: number; canManage: boolean }> {
    const organizationId = resolveScopeId(session);
    const personal = "personal:" + session.user.id;
    const scopes = organizationId !== personal && await this.access.ownScope(session, personal) ? [organizationId, personal] : [organizationId];
    const rows = await this.db.getRepository(Conversation).find({
      where: [{ organizationId: In(scopes) }, ...(sharedHosts.length ? [{ hostId: In(sharedHosts) }] : [])],
      order: { updatedAt: "DESC", id: "DESC" },
    });
    const conversations: Summary[] = [];
    // The list is polled. Fetch host reports and last-message metadata in batches, never bodies.
    // Home hosts all grant operate. A share still needs the current decision for this exact session.
    const cutoff = new Map<string, Date>();
    for (let start = 0; start < rows.length; start += 400) {
      const batch = rows.slice(start, start + 400);
      const hosts = await this.db.getRepository(Host).find({
        where: { id: In([...new Set(batch.map((row) => row.hostId))]) },
        select: { id: true, organizationId: true, label: true, lastHeartbeat: true },
      });
      const byHost = new Map(hosts.map((host) => [host.id, host]));
      const latest = await this.db.getRepository(ConversationMessage).createQueryBuilder("m")
        .select(["m.id", "m.role", "m.conversationId", "m.createdAt"])
        .where('m.sequence IN (SELECT MAX("sequence") FROM "conversation_messages" WHERE "conversationId" IN (:...ids) GROUP BY "conversationId")',
          { ids: batch.map((row) => row.id) }).getMany();
      const byConversation = new Map(latest.map((message) => [message.conversationId, message]));
      for (const row of batch) {
        const host = byHost.get(row.hostId);
        if (!host || host.organizationId !== row.organizationId) continue;
        if (!scopes.includes(row.organizationId)) {
          try {
            await this.authorized(session, row);
          } catch (error) {
            if (refusesAccess(error)) continue;
            throw error;
          }
        }
        const since = cutoff.get(row.organizationId) ?? await this.since(row.organizationId);
        cutoff.set(row.organizationId, since);
        const last = byConversation.get(row.id);
        conversations.push(await this.summary(row, host, false, last && last.createdAt > since ? last : null));
      }
    }
    return { conversations, retentionDays: await this.days(organizationId), canManage: canManageFleet(session) };
  }

  private async summary(row: Conversation, host: Host, includeAsk = false, knownLast?: Last | null): Promise<Summary> {
    const current = reported(host, row);
    const same = matches(row, current);
    const online = this.registry.isConnected(row.hostId);
    const connected = !row.disconnectedAt && same && online && this.registry.conversationAbility(row.hostId);
    const last = knownLast !== undefined ? knownLast : await this.db.getRepository(ConversationMessage).findOne({
      where: { conversationId: row.id, createdAt: MoreThan(await this.since(row.organizationId)) },
      select: { id: true, role: true }, order: { sequence: "DESC" },
    });
    return {
      id: row.id, hostId: row.hostId, hostLabel: host.label, backend: row.backend, sessionKey: row.sessionKey,
      name: same && current ? current.name : row.name, provider: row.provider, connected,
      state: row.disconnectedAt || !same ? "ended" : !online ? "offline" : connected ? stateOf(current) : "unknown",
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
      ...(last ? { lastRole: last.role, lastMessageId: last.id } : {}),
      ...(connected && current?.activity?.ask ? {
        askId: current.activity.ask.id, askKind: current.activity.ask.kind,
        ...(includeAsk ? { ask: current.activity.ask } : {}),
      } : {}),
    };
  }

  async detail(session: AuthSession, id: string, before?: string): Promise<{ conversation: Summary; messages: Message[]; next: string | null }> {
    const { row, host } = await this.find(session, id);
    const repo = this.db.getRepository(ConversationMessage);
    const cursor = before ? await repo.findOneBy({ id: before, conversationId: id }) : null;
    if (before && !cursor) throw missing();
    const page = await repo.find({
      where: { conversationId: id, createdAt: MoreThan(await this.since(row.organizationId)), ...(cursor ? { sequence: LessThan(cursor.sequence) } : {}) },
      select: { id: true, role: true, text: true, createdAt: true },
      order: { sequence: "DESC" }, take: PAGE + 1,
    });
    const messages = page.slice(0, PAGE).reverse().map((m) => ({ id: m.id, role: m.role, text: m.text, createdAt: m.createdAt.toISOString() }));
    return { conversation: await this.summary(row, host, true), messages, next: page.length > PAGE ? messages[0].id : null };
  }

  async requireActive(session: AuthSession, id: string): Promise<Summary & Pick<Conversation, "organizationId" | "sessionCreatedAt" | "cliId">> {
    const { row, host } = await this.find(session, id);
    const summary = await this.summary(row, host, true);
    if (!summary.connected) throw new AppException("CONVERSATION_INACTIVE", "The conversation is not connected", 409);
    return { ...summary, organizationId: row.organizationId, sessionCreatedAt: row.sessionCreatedAt, cliId: row.cliId };
  }

  async active(id: string): Promise<boolean> {
    return this.db.getRepository(Conversation).existsBy({ id, disconnectedAt: IsNull() });
  }

  async disconnect(session: AuthSession, id: string): Promise<{ ok: true }> {
    await this.find(session, id);
    await this.close(id);
    return { ok: true };
  }

  private async close(id: string): Promise<void> {
    await this.db.getRepository(Conversation).update({ id, disconnectedAt: IsNull() }, { disconnectedAt: new Date(this.now()) });
  }

  /** What connecting would be refused for, and what it would connect; changes nothing. */
  async judgeConnect(session: AuthSession, target: Target) {
    const { hostId, backend, sessionKey, provider } = target;
    const { homeScope: organizationId } = await this.access.session(session, hostId, backend === "native" ? sessionKey : "", "operate");
    const host = await this.db.getRepository(Host).findOneBy({ id: hostId, organizationId });
    if (!host) throw missing();
    if (!this.registry.isConnected(hostId)) throw new AppException("CONVERSATION_OFFLINE", "The host is not connected", 409);
    if (!this.registry.conversationAbility(hostId)) throw new AppException("CONVERSATION_UNSUPPORTED", "The agent cannot collect conversations", 409);
    const current = reported(host, target);
    if (!current?.createdAt) throw new AppException("SESSION_NOT_FOUND", "The session is not reported with a creation time", 404);
    const activity = current.activity;
    if ((activity?.profile ?? activity?.program) !== provider) throw new AppException("CONVERSATION_CHANGED", "Check which program is running", 409);
    const prior = await this.db.getRepository(Conversation).findOneBy({ hostId, backend, sessionKey, disconnectedAt: IsNull() });
    const replaces = prior && (prior.organizationId !== organizationId || !matches(prior, current)) ? prior.id : null;
    // One chat for a session: the unique index refuses a second one however it gets here.
    if (prior && !replaces) throw connectedAlready();
    return { organizationId, host, current, createdAt: current.createdAt, cliId: activity?.conversation?.id ?? null, replaces };
  }

  async connect(session: AuthSession, target: Target): Promise<Summary> {
    const { hostId, backend, sessionKey, provider } = target;
    const { organizationId, host, current, createdAt, cliId, replaces } = await this.judgeConnect(session, target);
    const repo = this.db.getRepository(Conversation);
    if (replaces) await this.close(replaces);
    const id = randomUUID();
    const at = new Date(this.now());
    await repo.createQueryBuilder().insert().values({
      id, organizationId, hostId, backend, sessionKey, provider, name: current.name,
      sessionCreatedAt: createdAt, cliId,
      createdAt: at, updatedAt: at, disconnectedAt: null,
    }).orIgnore().execute();
    const row = await repo.findOneBy({ id });
    if (!row) throw connectedAlready();
    return this.summary(row, host);
  }

  async hostLeft(hostId: string, organizationId: string): Promise<void> {
    await this.db.getRepository(Conversation).update({ hostId, organizationId, disconnectedAt: IsNull() }, { disconnectedAt: new Date(this.now()) });
  }

  /** Stop collecting after a session or program replacement, even if the id subsequently returns. */
  async noteHeartbeat(hostId: string, sessions: MuxSession[], nativeListed?: boolean): Promise<void> {
    const rows = await this.db.getRepository(Conversation).findBy({ hostId, disconnectedAt: IsNull() });
    for (const row of rows) {
      const current = sessions.find((item) => sessionKeyOf(item, row.backend) === row.sessionKey);
      if (!current && (sessions.length >= 256 || (row.backend === "native" && !nativeListed && !sessions.some((s) => s.backend === "native")))) continue;
      if (!matches(row, current)) await this.close(row.id);
    }
  }

  /** No prompt, answer, path or account is kept between a probe and its append. */
  private readonly probes = new Map<string, number>();

  private probeKey(id: string, event: LocalConversation): string {
    return JSON.stringify([id, event.eventId, event.role, event.provider, event.conversationId, event.createdAt]);
  }

  private async capture(caller: LocalCaller, event: LocalConversation): Promise<Conversation | null> {
    const { hostId, organizationId, backend, sessionKey } = caller;
    if (!event.createdAt || !event.conversationId || !this.registry.conversationAbility(hostId)) return null;
    const row = await this.db.getRepository(Conversation).findOneBy({
      hostId, organizationId, backend, sessionKey, provider: event.provider,
      sessionCreatedAt: event.createdAt, disconnectedAt: IsNull(),
    });
    if (!row || (row.cliId && row.cliId !== event.conversationId)) return null;
    const host = await this.db.getRepository(Host).findOneBy({ id: hostId, organizationId });
    const current = host ? reported(host, row) : undefined;
    const activity = current?.activity;
    if (!matches(row, current) || (activity?.profile ?? activity?.program) !== row.provider) return null;
    if (activity?.conversation && activity.conversation.id !== event.conversationId) return null;
    return row;
  }

  async probe(caller: LocalCaller, event: LocalConversation): Promise<{ id: string } | null> {
    if (event.id || event.text !== undefined) return null;
    const row = await this.capture(caller, event);
    if (!row || await this.db.getRepository(ConversationMessage).existsBy({ conversationId: row.id, eventId: event.eventId })) return null;
    const now = this.now();
    for (const [key, until] of this.probes) {
      if (until > now) break;
      this.probes.delete(key);
    }
    if (this.probes.size >= 4096) return null;
    const key = this.probeKey(row.id, event);
    this.probes.delete(key);
    this.probes.set(key, now + 30_000);
    return { id: row.id };
  }

  async append(caller: LocalCaller, event: LocalConversation): Promise<boolean> {
    const { id, text, eventId, role, conversationId: cliId } = event;
    if (!id || !text || !cliId) return false;
    const key = this.probeKey(id, event);
    if ((this.probes.get(key) ?? 0) <= this.now()) return false;
    this.probes.delete(key);
    assertStorable({ text, eventId });
    const row = await this.capture(caller, event);
    if (row?.id !== id) return false;
    const at = new Date(this.now());
    return this.db.transaction(async (tx) => {
      // Lock before the insert. A disconnect or another CLI winning the first write closes this gate.
      const changed = await tx.update(Conversation, [
        { id, disconnectedAt: IsNull(), cliId: IsNull() }, { id, disconnectedAt: IsNull(), cliId },
      ], { cliId, updatedAt: at });
      if (!changed.affected) return false;
      const message = randomUUID();
      await tx.createQueryBuilder().insert().into(ConversationMessage)
        .values({ id: message, conversationId: id, eventId, role, text, createdAt: at }).orIgnore().execute();
      return tx.existsBy(ConversationMessage, { id: message });
    });
  }
}
