import { cutoff, expireConversations, MESSAGES_PAGE, sweepConversations } from "./retention";
import { isUUID } from "class-validator";
import { createHash, randomUUID } from "node:crypto";
import type { LocalConversation, MuxAsk, MuxSession } from "@pdmux/protocol";
import { In, IsNull, LessThan, MoreThan, type DataSource, type EntityManager, type FindOptionsWhere } from "typeorm";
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
import type { ConversationOutgoing, Outgoing } from "./outgoing";
import { matches, PROBE_LIFE_MS, reported, movedOn } from "./session-match";

type Target = Pick<Conversation, "hostId" | "backend" | "sessionKey" | "provider">;
/**
 * Which ask this is. An agent that predates ids gives none: what is asked then stands for it, so only the same thing
 * asked twice in a row reads as one.
 */
export function askIdentity(ask: MuxAsk): string {
  return ask.id ?? `text:${createHash("sha256").update(JSON.stringify(ask)).digest("hex").slice(0, 32)}`;
}

/** Between two notices that one host's chats have new messages. */
export const MESSAGE_NOTICE_MS = 1_000;

/** Told when an organization's chats change; the notice carries no text. */
export interface ConversationEvents {
  publishConversationsChanged(scopeId: string, hostId: string): void;
}
type Registry = { isConnected(id: string): boolean; conversationAbility(id: string): boolean };
type Role = ConversationMessage["role"];
export interface Summary extends Target {
  id: string;
  hostLabel: string;
  name: string;
  connected: boolean;
  /**
   * Whether a message can be sent whatever the AI is doing: the server holds it until it can go in. ⚠ NOT HOW IT GOES IN: that
   * is the agent's own `muxActivity.takesPrompts`, read when its turn comes. False only where nothing says what the AI does.
   */
  takesPrompts: boolean;
  state: "idle" | "busy" | "waiting" | "draft" | "offline" | "ended" | "unknown";
  updatedAt: string;
  createdAt: string;
  ask?: MuxAsk;
  askId?: string;
  askKind?: string;
  lastRole?: Role;
  lastMessageId?: string;
  /** How many messages of the chat are not delivered (`outgoing` of its detail, without the delivered ones); absent when none. */
  undelivered?: number;
  /**
   * Which conversation of its CLI the chat keeps, as a mark: equal for two chats of one conversation, as after a disconnect
   * and a new connect. Absent while neither the host nor a message has named it.
   */
  conversation?: string;
}

export type Last = Pick<ConversationMessage, "role" | "id" | "createdAt" | "conversationId">;
type Message = { id: string; role: Role; text: string; createdAt: string };
const missing = (): AppException => new AppException("CONVERSATION_NOT_FOUND", "Conversation not found", 404);
const connectedAlready = (): AppException => new AppException("CONVERSATION_CONNECTED", "A conversation is already connected", 409);
/** How often a key's reading of conversations is recorded, under one giving of the permission. */
const READ_RECORD_EVERY_MS = 86_400_000;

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
    private readonly events?: ConversationEvents,
  ) {}

  private outgoing: ConversationOutgoing | null = null;

  /** The messages that are not in a record yet (`connectOutgoing`). */
  setOutgoing(outgoing: ConversationOutgoing): void {
    this.outgoing = outgoing;
  }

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

  /** A message of the organization's chats this old or older is past its retention. */
  async since(organizationId: string): Promise<Date> {
    return cutoff(this.now(), await this.days(organizationId));
  }

  async setRetention(session: AuthSession, days: number): Promise<{ retentionDays: number }> {
    assertCanManageFleet(session);
    const organizationId = resolveScopeId(session);
    await this.db.getRepository(ConversationRetention).upsert({ organizationId, days }, ["organizationId"]);
    await expireConversations(this.db, organizationId, await this.since(organizationId), this.changed);
    return { retentionDays: days };
  }

  async sweep(): Promise<void> {
    await sweepConversations(this.db, this.now(), this.changed);
  }

  private readonly changed = (organizationId: string, hostId: string): void => this.events?.publishConversationsChanged(organizationId, hostId);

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

  /** Whether the caller may operate the chat's terminal now. A read that failed throws. */
  async grants(session: AuthSession, row: Conversation): Promise<boolean> {
    try {
      await this.authorized(session, row);
      return true;
    } catch (error) {
      if (refusesAccess(error)) return false;
      throw error;
    }
  }

  private async find(session: AuthSession, id: string): Promise<{ row: Conversation; host: Host }> {
    if (!isUUID(id)) throw missing();
    const row = await this.db.getRepository(Conversation).findOneBy({ id });
    if (!row) throw missing();
    return { row, host: await this.authorized(session, row) };
  }

  /** The scopes a caller reads whole: the active organization, and their personal one beside it. */
  async scopesOf(session: AuthSession): Promise<string[]> {
    const organizationId = resolveScopeId(session);
    const personal = "personal:" + session.user.id;
    return organizationId !== personal && await this.access.ownScope(session, personal) ? [organizationId, personal] : [organizationId];
  }

  /**
   * The chats the caller reaches, newest first, with their hosts: the active organization, the personal scope beside
   * it, and what is shared to them. `scopes` are the first two, which the caller reaches whole. `ids` narrows it to
   * these, however many.
   */
  async reachable(
    session: AuthSession, sharedHosts: string[] = [], only?: FindOptionsWhere<Conversation>, ids?: readonly string[],
  ): Promise<{ scopes: string[]; chats: { row: Conversation; host: Host }[] }> {
    const scopes = await this.scopesOf(session);
    // A narrowing that names a host leaves no other host to ask about.
    const shared = typeof only?.hostId === "string" ? sharedHosts.filter((hostId) => hostId === only.hostId) : sharedHosts;
    const find = (which?: FindOptionsWhere<Conversation>): Promise<Conversation[]> => this.db.getRepository(Conversation).find({
      where: [{ organizationId: In(scopes), ...which }, ...(shared.length ? [{ hostId: In(shared), ...which }] : [])],
      order: { updatedAt: "DESC", id: "DESC" },
    });
    let rows: Conversation[] = [];
    if (ids) {
      for (let start = 0; start < ids.length; start += 400) rows = rows.concat(await find({ ...only, id: In(ids.slice(start, start + 400)) }));
      rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.id < b.id ? 1 : -1));
    } else rows = await find(only);
    const chats: { row: Conversation; host: Host }[] = [];
    /** What a share answered for a session in this read: every chat of one session has the same answer. */
    const granted = new Map<string, boolean>();
    // Home hosts all grant operate. A share still needs the current decision for this exact session.
    for (let start = 0; start < rows.length; start += 400) {
      const batch = rows.slice(start, start + 400);
      const hosts = await this.db.getRepository(Host).find({
        where: { id: In([...new Set(batch.map((row) => row.hostId))]) },
        select: { id: true, organizationId: true, label: true, lastHeartbeat: true },
      });
      const byHost = new Map(hosts.map((host) => [host.id, host]));
      for (const row of batch) {
        const host = byHost.get(row.hostId);
        if (!host || host.organizationId !== row.organizationId) continue;
        if (!scopes.includes(row.organizationId)) {
          // `authorized` refuses a shared chat of a session that ended. Left out here, it costs no statement: a host
          // keeps hundreds of them, and every notice about it asks this.
          if (!matches(row, reported(host, row))) continue;
          const target = `${row.hostId} ${row.backend === "native" ? row.sessionKey : ""}`;
          if (!granted.has(target)) granted.set(target, await this.grants(session, row));
          if (!granted.get(target)) continue;
        }
        chats.push({ row, host });
      }
    }
    return { scopes, chats };
  }

  async list(session: AuthSession, sharedHosts: string[] = []): Promise<{ conversations: Summary[]; retentionDays: number; canManage: boolean }> {
    const organizationId = resolveScopeId(session);
    const { chats } = await this.reachable(session, sharedHosts);
    const conversations: Summary[] = [];
    // The list is polled. Fetch last-message metadata in batches, never bodies.
    const cutoff = new Map<string, Date>();
    for (let start = 0; start < chats.length; start += 400) {
      const batch = chats.slice(start, start + 400);
      const latest = await this.db.getRepository(ConversationMessage).createQueryBuilder("m")
        .select(["m.id", "m.role", "m.conversationId", "m.createdAt"])
        .where('m.sequence IN (SELECT MAX("sequence") FROM "conversation_messages" WHERE "conversationId" IN (:...ids) GROUP BY "conversationId")',
          { ids: batch.map(({ row }) => row.id) }).getMany();
      const undelivered = await this.undelivered(batch.map(({ row }) => row));
      const byConversation = new Map(latest.map((message) => [message.conversationId, message]));
      for (const { row, host } of batch) {
        const since = cutoff.get(row.organizationId) ?? await this.since(row.organizationId);
        cutoff.set(row.organizationId, since);
        const last = byConversation.get(row.id);
        conversations.push(await this.summary(row, host, false, last && last.createdAt > since ? last : null, undelivered.get(row.id)));
      }
    }
    return { conversations, retentionDays: await this.days(organizationId), canManage: canManageFleet(session) };
  }

  /** The `undelivered` of these chats' summaries, read at once. */
  async undelivered(chats: readonly Conversation[]): Promise<Map<string, number>> {
    return this.outgoing?.undelivered(chats) ?? new Map<string, number>();
  }

  async summary(row: Conversation, host: Host, includeAsk = false, knownLast?: Last | null, undelivered = 0): Promise<Summary> {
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
      takesPrompts: connected && (current?.activity?.takesPrompts === true || stateOf(current) !== "unknown"),
      state: row.disconnectedAt || !same ? "ended" : !online ? "offline" : connected ? stateOf(current) : "unknown",
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
      ...(row.cliId ? { conversation: createHash("sha256").update(row.cliId).digest("hex").slice(0, 16) } : {}),
      ...(last ? { lastRole: last.role, lastMessageId: last.id } : {}),
      ...(undelivered > 0 ? { undelivered } : {}),
      ...(connected && current?.activity?.ask ? {
        askId: current.activity.ask.id, askKind: current.activity.ask.kind,
        ...(includeAsk ? { ask: current.activity.ask } : {}),
      } : {}),
    };
  }

  /** `keptSince`, for a reader that named a size: what was said then or before is not kept any more, also of the pages it read earlier. */
  async detail(session: AuthSession, id: string, before?: string, limit?: number): Promise<{ conversation: Summary; messages: Message[]; outgoing: Outgoing[]; next: string | null; keptSince?: string }> {
    const size = limit ?? MESSAGES_PAGE;
    const { row, host } = await this.find(session, id);
    const since = await this.since(row.organizationId);
    const shown = await this.outgoing?.shown(row);
    // Only once the chat has ended: from then on its record takes nothing more, so a report that is late cannot come.
    const movedFrom = row.disconnectedAt && movedOn(row, reported(host, row)) ? row.id : undefined;
    // ⚠ ONE MOMENT FOR BOTH: a message moves from `outgoing` into the record in one transaction, so it is in one of the two here.
    const { page, outgoing } = await this.atOnce(async (manager) => {
      const repo = manager.getRepository(ConversationMessage);
      const cursor = before ? await repo.findOneBy({ id: before, conversationId: id }) : null;
      if (before && !cursor) throw missing();
      return {
        page: await repo.find({
          where: { conversationId: id, createdAt: MoreThan(since), ...(cursor ? { sequence: LessThan(cursor.sequence) } : {}) },
          select: { id: true, role: true, text: true, createdAt: true },
          order: { sequence: "DESC" }, take: size + 1,
        }),
        outgoing: shown && this.outgoing ? await this.outgoing.list(session, shown, manager, movedFrom) : [],
      };
    });
    const messages = page.slice(0, size).reverse().map((m) => ({ id: m.id, role: m.role, text: m.text, createdAt: m.createdAt.toISOString() }));
    const conversation = await this.summary(row, host, true, undefined, outgoing.filter(({ state }) => state !== "delivered").length);
    return { conversation, messages, outgoing, next: page.length > size ? messages[0].id : null, ...(limit === undefined ? {} : { keptSince: since.toISOString() }) };
  }

  /** Reads from one state of the database, whatever is stored meanwhile. */
  private atOnce<T>(read: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.db.options.type === "postgres" ? this.db.transaction("REPEATABLE READ", read) : this.db.transaction(read);
  }

  /** The chat a request is about. `wayIn`: its CLI has a way of its own to take a prompt now. */
  async requireActive(session: AuthSession, id: string): Promise<Summary & Pick<Conversation, "organizationId" | "sessionCreatedAt" | "cliId"> & { wayIn: boolean }> {
    const { row, host } = await this.find(session, id);
    const summary = await this.summary(row, host, true);
    if (!summary.connected) throw new AppException("CONVERSATION_INACTIVE", "The conversation is not connected", 409);
    return { ...summary, organizationId: row.organizationId, sessionCreatedAt: row.sessionCreatedAt, cliId: row.cliId, wayIn: reported(host, row)?.activity?.takesPrompts === true };
  }

  /** Takes back a message that waits, or clears one that ended (`ConversationOutgoing.remove`). */
  async removeOutgoing(session: AuthSession, id: string, outgoingId: string, expect?: "waiting"): Promise<{ ok: true }> {
    const { row } = await this.find(session, id);
    if (!this.outgoing) throw missing();
    await this.outgoing.remove(session, row, outgoingId, expect);
    return { ok: true };
  }

  async active(id: string): Promise<boolean> {
    return this.db.getRepository(Conversation).existsBy({ id, disconnectedAt: IsNull() });
  }

  async disconnect(session: AuthSession, id: string): Promise<{ ok: true }> {
    const { row } = await this.find(session, id);
    await this.close(row);
    return { ok: true };
  }

  private async close(row: Pick<Conversation, "id" | "organizationId" | "hostId">): Promise<void> {
    const closed = await this.db.getRepository(Conversation).update({ id: row.id, disconnectedAt: IsNull() }, { disconnectedAt: new Date(this.now()) });
    this.asks.delete(row.id);
    if (!closed.affected) return;
    this.changed(row.organizationId, row.hostId);
    const ended = await this.db.getRepository(Conversation).findOneBy({ id: row.id });
    if (ended) await this.outgoing?.ended(ended);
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
    const replaces = prior && (prior.organizationId !== organizationId || !matches(prior, current)) ? prior : null;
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
    this.changed(organizationId, hostId);
    return this.summary(row, host);
  }

  async hostLeft(hostId: string, organizationId: string): Promise<void> {
    const rows = await this.db.getRepository(Conversation).find({ where: { hostId, organizationId, disconnectedAt: IsNull() }, select: { id: true, organizationId: true, hostId: true } });
    for (const row of rows) await this.close(row);
  }

  /** The question or approval last reported for each connected chat, so that only a change is told. */
  private readonly asks = new Map<string, string>();

  /**
   * A host's agent went or came: what its chats wait for changed with it, whatever was last reported. What was kept of
   * their asks is forgotten, so the next report of one is told again.
   */
  async connectionChanged(hostId: string): Promise<void> {
    const rows = await this.db.getRepository(Conversation).find({ where: { hostId, disconnectedAt: IsNull() }, select: { id: true, organizationId: true } });
    this.outgoing?.connectionChanged(hostId);
    for (const row of rows) this.asks.delete(row.id);
    for (const organizationId of new Set(rows.map((row) => row.organizationId))) this.changed(organizationId, hostId);
  }

  /** The hosts whose new messages were told a moment ago; true where more arrived since. */
  private readonly told = new Map<string, boolean>();

  /** A host's new messages: the first is told at once, then at most one a second, and the last one is always told. */
  private messageAdded(organizationId: string, hostId: string): void {
    const key = `${organizationId} ${hostId}`;
    if (this.told.has(key)) {
      this.told.set(key, true);
      return;
    }
    this.changed(organizationId, hostId);
    this.told.set(key, false);
    const later = setTimeout(() => {
      const more = this.told.get(key);
      this.told.delete(key);
      if (more) this.messageAdded(organizationId, hostId);
    }, MESSAGE_NOTICE_MS);
    later.unref?.();
  }

  private noteAsk(row: Conversation, askId: string | undefined): void {
    if (this.asks.get(row.id) === askId) return;
    if (askId === undefined) this.asks.delete(row.id);
    else this.asks.set(row.id, askId);
    this.changed(row.organizationId, row.hostId);
  }

  /** Stop collecting after a session or program replacement, even if the id subsequently returns. */
  async noteHeartbeat(hostId: string, sessions: MuxSession[], nativeListed?: boolean): Promise<void> {
    const rows = await this.db.getRepository(Conversation).findBy({ hostId, disconnectedAt: IsNull() });
    for (const row of rows) {
      const current = sessions.find((item) => sessionKeyOf(item, row.backend) === row.sessionKey);
      if (!current && (sessions.length >= 256 || (row.backend === "native" && !nativeListed && !sessions.some((s) => s.backend === "native")))) continue;
      if (!matches(row, current)) await this.close(row);
      else this.noteAsk(row, current?.activity?.ask ? askIdentity(current.activity.ask) : undefined);
    }
    if (rows.length > 0) await this.outgoing?.noteHeartbeat(hostId, sessions);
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
    this.probes.set(key, now + PROBE_LIFE_MS);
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
    const kept = await this.db.transaction(async (tx) => {
      // Lock before the insert. A disconnect or another CLI winning the first write closes this gate.
      const changed = await tx.update(Conversation, [
        { id, disconnectedAt: IsNull(), cliId: IsNull() }, { id, disconnectedAt: IsNull(), cliId },
      ], { cliId, updatedAt: at });
      if (!changed.affected) return false;
      const message = randomUUID();
      await tx.createQueryBuilder().insert().into(ConversationMessage)
        .values({ id: message, conversationId: id, eventId, role, text, createdAt: at }).orIgnore().execute();
      if (!await tx.existsBy(ConversationMessage, { id: message })) return false;
      if (role === "user") await this.outgoing?.recorded(tx, row, text, message);
      return true;
    });
    if (!kept) return false;
    this.messageAdded(row.organizationId, row.hostId);
    if (role === "assistant") await this.outgoing?.answered(row);
    return true;
  }
}
