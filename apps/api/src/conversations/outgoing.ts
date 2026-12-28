import { In, IsNull, LessThanOrEqual, MoreThan, Not, type DataSource, type EntityManager, type FindOptionsWhere } from "typeorm";
import type { MuxActivity, MuxSession } from "@pdmux/protocol";

import type { AuthSession } from "../auth/auth.service";
import { INLET_ROW, UNCLEARED_ROW, clearedRequest, isTyped, messagesOf, TAKEN_BACK, type OutgoingLook, type OutgoingPort } from "../automation/inlet";
import type { DispatchStatus, SessionDispatch } from "../automation/session-dispatch.entity";
import { SessionDispatch as Dispatches } from "../automation/session-dispatch.entity";
import { DISPATCH_TIMEOUT_MS, INLET_TTL_MS, SERVER_GRACE_MS, sessionKeyOf, type SessionDispatchService } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { Host } from "../hosts/host.entity";
import { ProductLogger } from "../logging/product-logger";
import { Conversation, ConversationMessage } from "./conversation.entity";
import { matches, PROBE_LIFE_MS, reported } from "./session-match";

/** How many messages of one conversation may wait. */
export const OUTGOING_WAITING_MAX = 20;
/** How many ended ones of one person it shows: beyond them that person's oldest go. ⚠ THEY NEVER KEEP ANYBODY FROM SENDING. */
export const OUTGOING_ENDED_MAX = 20;
/** A delivered message that the record never got (a hook missed it) is shown this long, and one that was not delivered this long. */
export const DELIVERED_SHOWN_MS = 60 * 60_000;
export const ENDED_SHOWN_MS = 24 * 60 * 60_000;
/**
 * How long after it was handed over the CLI's report of a message can still come: the agent has a minute for it, the server
 * waits a little longer for the answer, and the report that brings the prompt is let in for so long after it asked. The agent
 * tries a report again for 20 seconds after the hook ran, and no longer, so the same words later are somebody's new prompt.
 */
export const REPORT_WINDOW_MS = DISPATCH_TIMEOUT_MS + SERVER_GRACE_MS + PROBE_LIFE_MS;
/** A message written for a way in that a session is reported this long without is typed, as for an AI that never had one. */
export const WAY_IN_GONE_MS = 30_000;
/** An AI still reported idle this long after a prompt went in, with nothing that shows the end of its turn, is taken to have rested. */
export const RESTED_MS = 30_000;
/** How many chats one read asks about. */
const BATCH = 400;

export type OutgoingState = "waiting" | "delivered" | "failed" | "uncertain";

/** A message that is not in the conversation's record yet. */
export interface Outgoing {
  id: string;
  /** Empty where another server, older than these messages, ended it and wiped its words. */
  text: string;
  createdAt: string;
  state: OutgoingState;
  /** Why it waits, failed or is uncertain; null when there is nothing to say. */
  code: string | null;
  /** Until when it waits; null once it ended. */
  until: string | null;
  /** Whether the reader wrote it: only its writer takes it back or clears it. */
  mine: boolean;
  /** Only where `mine`: the `requestId` it was sent with, to find a send whose answer was lost. */
  requestId?: string;
}

/** Who wrote a message, as their access is judged once more when it goes out. */
export interface OutgoingWriter {
  userId: string;
  /** The scope they were in. */
  scope: string;
  /** The API key they used, if any. */
  keyId?: string;
}

export interface OutgoingDeps {
  db: DataSource;
  registry: { isConnected(hostId: string): boolean; connectedSince(hostId: string): number | null };
  hosts: { heartbeatReceivedAt(hostId: string): number | null };
  dispatches: Pick<SessionDispatchService, "takeBack" | "retryHeld" | "refuseHeld">;
  /** What an organization's chats are kept for: a message this old or older is past it. */
  since(organizationId: string): Promise<Date>;
  /** Whether the writer still has a place in that scope, and their key its permission. */
  standing(writer: OutgoingWriter): Promise<boolean>;
  /** Whether this session may still operate the conversation's terminal. */
  grants(session: AuthSession, chat: Conversation): Promise<boolean>;
  events?: { publishConversationsChanged(scopeId: string, hostId: string): void } | undefined;
  now?: () => number;
}

/**
 * A delivered message that the record of an ended chat never got, after the session went on to another conversation of
 * its CLI: it may have gone to that one. Nothing tells it from a prompt whose report was missed, so it is no more than may.
 */
export const MOVED = "CONVERSATION_MOVED";

type Chat = Pick<Conversation, "id" | "organizationId" | "hostId">;
type Shown = FindOptionsWhere<SessionDispatch>[];
const WAITING: readonly DispatchStatus[] = ["queued", "sent"];
const HANDED: readonly DispatchStatus[] = ["sent", "done", "needs-attention"];
const UNDELIVERED: readonly DispatchStatus[] = ["refused", "failed", "needs-attention", "expired"];
const FINAL: readonly DispatchStatus[] = ["done", ...UNDELIVERED];
const INACTIVE = { refuse: "CONVERSATION_INACTIVE", message: "The conversation ended before this was sent" } as const;

function stateOf(status: DispatchStatus): OutgoingState {
  if (status === "queued" || status === "sent") return "waiting";
  if (status === "done") return "delivered";
  return status === "needs-attention" ? "uncertain" : "failed";
}

function viewOf(row: SessionDispatch, session: AuthSession): Outgoing {
  const state = stateOf(row.status);
  const mine = row.requestedById === session.user.id;
  return {
    id: row.id, text: row.request?.text ?? "", createdAt: row.createdAt.toISOString(), state,
    code: state === "delivered" ? null : row.code,
    until: state === "waiting" ? new Date(row.createdAt.getTime() + INLET_TTL_MS).toISOString() : null,
    mine, ...(mine && row.request?.requestId ? { requestId: row.request.requestId } : {}),
  };
}

/** A CLI may tidy line ends and the ends of a prompt. */
const plain = (text: string): string => text.replace(/\r\n?/g, "\n").trim();

/** Whether nothing is in the way of a message in a CLI that takes it by its own means. A draft in the input box is not touched. */
const isFree = ({ state, ask }: MuxActivity): boolean => (state === "idle" || state === "draft") && !ask;

/** Whether one may go in at all, by the way the session has now. A draft in the input box is in the way of typing alone. */
const mayTake = (activity: MuxActivity): boolean => (activity.takesPrompts === true ? isFree(activity) : activity.state === "idle" && !activity.ask);

/**
 * Whether an idle AI has rested since `last`, the prompt that went in before. A report can be from before that prompt's turn,
 * and an Enter is confirmed before the CLI says that it works. Both times of a state are the host's, so they compare as they are;
 * they are whole seconds, so one of the same second says nothing. Neither does a turn so short that no look of the agent saw it.
 * The chat's record can show the end of both (`ConversationOutgoing.answeredLast`).
 */
function hasRested({ activity: then, finishedAt }: Pick<SessionDispatch, "activity" | "finishedAt">, { since }: MuxActivity, received: number): boolean {
  if (then?.since !== undefined && since !== undefined && since > then.since) return true;
  return received - (finishedAt?.getTime() ?? 0) >= RESTED_MS;
}

/** What has to change before a message the CLI did not take is worth another try. */
function signOf({ takesPrompts, state, since, humanInputAt, humanAnswerAt }: MuxActivity): string {
  return JSON.stringify([takesPrompts === true, state, since, humanInputAt, humanAnswerAt]);
}

/**
 * The messages of a chat that its record does not have yet: those that wait for the AI CLI to take them, and those whose
 * end a person still has to see. They are the dispatch rows with `inlet` (`automation/inlet.ts`) that are not `cleared`, so
 * nothing about them is kept in memory alone and a restart loses none.
 */
export class ConversationOutgoing implements OutgoingPort {
  private readonly logger = new ProductLogger(ConversationOutgoing.name);
  private readonly now: () => number;
  /** Per host and session: how the session stood at the last try, so that only a change is worth the next one. */
  private readonly tried = new Map<string, Map<string, string>>();
  /** Per host and session: since when this connection reports the session without its way in. */
  private readonly gone = new Map<string, Map<string, number>>();
  /** The hosts no message waits for, so that their reports read nothing. A row another process stored is the sweeper's. */
  private readonly quiet = new Set<string>();
  /** Counts what changed, so that a host is not called quiet by a read from before a message was stored. */
  private changes = 0;

  constructor(private readonly deps: OutgoingDeps) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * ⚠ WHICH ROWS A CHAT SHOWS, FOR THE LIST AND FOR THE COUNT ALIKE. First what is not delivered, then what is and the record
   * does not have yet. What ended is kept no longer than the chat's own messages are.
   */
  private async undeliveredRows(organizationId: string, conversations: readonly string[]): Promise<Shown> {
    const request = messagesOf(conversations);
    return [
      { organizationId, action: "send", status: In(WAITING), request },
      { organizationId, action: "send", status: In(UNDELIVERED), request, finishedAt: MoreThan(new Date(this.now() - ENDED_SHOWN_MS)), createdAt: MoreThan(await this.deps.since(organizationId)) },
    ];
  }

  /** What `list` reads by, made before a transaction: inside one nothing else may be asked. */
  async shown({ id, organizationId }: Pick<Chat, "id" | "organizationId">): Promise<Shown> {
    return [
      ...await this.undeliveredRows(organizationId, [id]),
      { organizationId, action: "send", status: "done", request: messagesOf([id], { text: true }), finishedAt: MoreThan(new Date(this.now() - DELIVERED_SHOWN_MS)) },
    ];
  }

  /** `movedFrom`: the chat, where it ended and its session is in another conversation now (`MOVED`). */
  async list(session: AuthSession, shown: Shown, manager: EntityManager = this.deps.db.manager, movedFrom?: string): Promise<Outgoing[]> {
    const rows = await manager.getRepository(Dispatches).find({ where: shown, order: { createdAt: "ASC", id: "ASC" } });
    const newest = movedFrom
      ? await manager.getRepository(ConversationMessage).findOne({ where: { conversationId: movedFrom }, select: { id: true, createdAt: true }, order: { sequence: "DESC" } })
      : null;
    return rows.map((row) => {
      const view = viewOf(row, session);
      // What the record got after it was handed over shows that the conversation went on with it.
      return movedFrom && row.status === "done" && row.sentAt && !(newest && newest.createdAt >= row.sentAt) ? { ...view, code: MOVED } : view;
    });
  }

  /** How many messages of each chat its list shows as not delivered; a chat with none is absent. ⚠ ONE READ FOR AN ORGANIZATION, NO TEXT: the list of chats is polled. */
  async undelivered(chats: readonly Chat[]): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const scopes = new Map<string, Chat[]>();
    for (const chat of chats) scopes.set(chat.organizationId, [...scopes.get(chat.organizationId) ?? [], chat]);
    const chatId = "d.request -> 'conversationGuard' ->> 'id'";
    for (const [organizationId, all] of scopes) {
      for (let start = 0; start < all.length; start += BATCH) {
        const batch = all.slice(start, start + BATCH);
        const hostId = In([...new Set(batch.map((chat) => chat.hostId))]);
        const rows = await this.deps.db.getRepository(Dispatches).createQueryBuilder("d").select(chatId, "id").addSelect("COUNT(*)", "count")
          .where((await this.undeliveredRows(organizationId, batch.map(({ id }) => id))).map((each) => ({ ...each, hostId })))
          .groupBy(chatId).getRawMany<{ id: string; count: string | number }>();
        for (const { id, count } of rows) counts.set(id, Number(count));
      }
    }
    return counts;
  }

  view(session: AuthSession, row: SessionDispatch): Outgoing {
    return viewOf(row, session);
  }

  private queued(chat: Pick<Chat, "id">): FindOptionsWhere<SessionDispatch> {
    return { status: "queued", request: messagesOf([chat.id]) };
  }

  /** Whether messages of the chat wait: a later one stands behind them. */
  async waits(chat: Pick<Chat, "id">): Promise<boolean> {
    return this.deps.db.getRepository(Dispatches).existsBy(this.queued(chat));
  }

  /** Refuses one more than may wait. Two at the same moment can both pass: the bound is on the pile, not exact. */
  async assertRoom(chat: Pick<Chat, "id">): Promise<void> {
    if (await this.deps.db.getRepository(Dispatches).countBy({ status: In(WAITING), request: messagesOf([chat.id]) }) < OUTGOING_WAITING_MAX) return;
    throw new AppException("CONVERSATION_QUEUE_FULL", `${OUTGOING_WAITING_MAX} messages already wait for this AI. Take one back or wait until it takes them.`, 409);
  }

  /** Lets go of a person's oldest ended messages once a new one is stored. ⚠ NEVER ANOTHER PERSON'S: they may not have seen what became of it. */
  async trim(chat: Pick<Chat, "id">, writerId: string): Promise<void> {
    try {
      const over = await this.deps.db.getRepository(Dispatches).find({
        where: { status: In(FINAL), request: messagesOf([chat.id]), requestedById: writerId }, order: { createdAt: "DESC", id: "DESC" }, skip: OUTGOING_ENDED_MAX, take: BATCH,
      });
      for (const row of over) await clear(this.deps.db.manager, row);
    } catch (error: unknown) {
      // The new message is stored, and saying otherwise would have it sent again. The next one tidies up.
      this.logger.warn(`Ended messages of a chat could not be cleared: ${error instanceof Error ? error.name : "unknown"}`);
    }
  }

  /**
   * Takes a waiting message back, or clears one that ended. `expect` `waiting`: only the first, so that who gives the text back
   * to its writer never does it for one that may have been said.
   *
   * ⚠ WHAT THE ROW SAYS WHEN IT IS WRITTEN DECIDES, and each write names the state it was read in. Its turn can come at this
   * very moment, and a message with the agent can come back: then it is looked at again.
   */
  async remove(session: AuthSession, chat: Chat, id: string, expect?: "waiting"): Promise<void> {
    const rows = this.deps.db.getRepository(Dispatches);
    for (let tries = 0; tries < 5; tries += 1) {
      const row = await rows.findOneBy((await this.shown(chat)).map((each) => ({ ...each, id })));
      if (!row) {
        const left = expect ? await rows.findOneBy({ id, request: messagesOf([chat.id], { cleared: true }), requestedById: session.user.id }) : null;
        if (left && left.code !== TAKEN_BACK) throw changedMeanwhile();
        throw new AppException("OUTGOING_NOT_FOUND", "This message is not waiting any more", 404);
      }
      if (row.requestedById !== session.user.id) throw new AppException("OUTGOING_NOT_YOURS", "Only the person who wrote a message can take it back", 403);
      if (row.status === "sent") break;
      if (row.status === "queued") {
        if (await this.deps.dispatches.takeBack(row)) return;
        continue;
      }
      if (expect) throw changedMeanwhile();
      if (await clear(this.deps.db.manager, row)) {
        this.changed(row);
        return;
      }
    }
    throw new AppException("OUTGOING_SENDING", "The message is being handed to the AI now, so it cannot be taken back", 409);
  }

  /**
   * The CLI reported `text` as a prompt of the conversation: the message pdmux handed it is in the record now and leaves the
   * list. Called in the transaction that writes the record.
   *
   * ⚠ NOTHING THE AGENT REPORTS NAMES THE DISPATCH, so it is found by its words among those handed over a moment ago
   * (`REPORT_WINDOW_MS`). Of two alike the one handed over last: the CLI takes one at a time, and an older one still here is one
   * whose report was missed. ⚠ ONE THAT IS STILL WITH THE AGENT IS ONLY MARKED AND KEEPS ITS TEXT: its answer decides
   * (`SessionDispatchService.settle`).
   *
   * `messageId`, the record's own message, is kept with the row for `answeredLast`. ⚠ NOT WHERE THE REPORT CAN BE AN EARLIER
   * MESSAGE'S, come late: one with the same words, or as long where its words are gone, whose own report was not seen.
   */
  async recorded(manager: EntityManager, chat: Pick<Chat, "id">, text: string, messageId: string): Promise<void> {
    const said = plain(text);
    const rows = manager.getRepository(Dispatches);
    const handed = await rows.find({
      where: { status: In(HANDED), request: messagesOf([chat.id], { cleared: true }), sentAt: MoreThan(new Date(this.now() - REPORT_WINDOW_MS)) },
      order: { sentAt: "DESC", id: "DESC" },
    });
    const latest = handed.find(({ request }) => request?.cleared !== true && request?.text !== undefined && plain(request.text) === said);
    if (!latest) return;
    const another = handed.some(({ id, request, textBytes }) => id !== latest.id && !request?.recordedAs
      && (request?.text ? plain(request.text) === said : textBytes === latest.textBytes));
    const recordedAs = another ? undefined : messageId;
    if (latest.status === "sent" && (await rows.update({ id: latest.id, status: "sent", request: UNCLEARED_ROW }, { request: { ...latest.request, cleared: true, ...(recordedAs ? { recordedAs } : {}) } })).affected) return;
    // It ended, or its answer came between the two: cleared where it was handed over, and left where it went back to wait.
    await clear(manager, latest, HANDED.filter((status) => status !== "sent"), recordedAs);
  }

  /**
   * The record has a new answer: what waits to be typed behind the prompt it answers may go in now. ⚠ NOTHING ELSE WAKES IT where
   * the host's reports say the same before and after a short turn. The answer is stored, so nothing here may fail it.
   */
  async answered(chat: Pick<Conversation, "id" | "hostId" | "backend" | "sessionKey">): Promise<void> {
    try {
      const next = await this.deps.db.getRepository(Dispatches).findOne({ where: this.queued(chat), order: { createdAt: "ASC", id: "ASC" } });
      if (!next) return;
      const host = await this.deps.db.getRepository(Host).findOneBy({ id: chat.hostId });
      const activity = host ? reported(host, chat)?.activity : undefined;
      // A report that it works is followed by one that it rests, which tries the message.
      if (activity && activity.takesPrompts !== true && mayTake(activity)) await this.deps.dispatches.retryHeld(next.id);
    } catch (error: unknown) {
      this.logger.warn(`A waiting message was not tried after an answer: ${error instanceof Error ? error.name : "unknown"}`);
    }
  }

  /** The conversation ended: what waits in it is for nobody any more. */
  async ended(chat: Pick<Chat, "id">): Promise<void> {
    for (const row of await this.deps.db.getRepository(Dispatches).findBy(this.queued(chat))) await this.deps.dispatches.refuseHeld(row.id, INACTIVE.refuse, INACTIVE.message);
  }

  changed(row: Pick<SessionDispatch, "organizationId" | "hostId">): void {
    this.changes += 1;
    this.quiet.delete(row.hostId);
    this.deps.events?.publishConversationsChanged(row.organizationId, row.hostId);
  }

  /** A host's agent went or came: what was tried with the one before says nothing about this one. */
  connectionChanged(hostId: string): void {
    this.tried.delete(hostId);
    this.gone.delete(hostId);
  }

  /** When the host last reported, by the agent that is connected now; null before its first report. */
  private heard(hostId: string): number | null {
    const since = this.deps.registry.isConnected(hostId) ? this.deps.registry.connectedSince(hostId) : null;
    const received = this.deps.hosts.heartbeatReceivedAt(hostId);
    return since === null || received === null || received < since ? null : received;
  }

  /**
   * Whether a message written now waits for the way in that was last reported. Not before the first report of a connection where
   * the agent may have restarted: Codex and OpenCode in a native session then have no way in until they say something, which an
   * idle one does not. The first report decides, as for a message written right after it. Claude Code opens its way in again by
   * itself, and in tmux the agent asks for it.
   */
  waitsForWay({ hostId, backend, provider }: Pick<Conversation, "hostId" | "backend" | "provider">): boolean {
    return backend !== "native" || provider === "claude" || this.heard(hostId) !== null;
  }

  /**
   * Whether the message may go in now, and how. ⚠ THE AGENT JUDGES AGAIN: a report is seconds old.
   *
   * A way in that is gone can come back in a moment (a CLI that restarts, a channel that is made anew), and typing then could
   * bring the message in twice or out of order. Gone for `WAY_IN_GONE_MS`, nothing says that it comes back: the message is typed.
   * One written where there was no way in waits for none, and takes one that opened meanwhile. Typing is only into an idle AI
   * without a draft. `INLET_LATER` and `INLET_GONE` both say that nothing of it was handed over.
   */
  private wayIn(row: SessionDispatch, key: string, activity: MuxActivity): { typed: boolean } | { later: string } {
    const typed = activity.takesPrompts !== true;
    const since = this.gone.get(row.hostId)?.get(key);
    if (typed && !isTyped(row) && (since === undefined || this.now() - since < WAY_IN_GONE_MS)) return { later: "INLET_GONE" };
    return mayTake(activity) ? { typed } : { later: "INLET_LATER" };
  }

  /**
   * ⚠ ONE TYPED MESSAGE FOR ONE TURN: whether the AI has rested since the last prompt pdmux put into the session, whoever asked
   * for it, and what says so: the host's `report`, or else the chat's `record`.
   */
  private async rested({ hostId, backend, sessionKey }: SessionDispatch, chat: Conversation, activity: MuxActivity, received: number): Promise<"report" | "record" | null> {
    const last = await this.deps.db.getRepository(Dispatches).findOne({
      where: { hostId, backend, sessionKey, action: "send", status: In(HANDED), sentAt: Not(IsNull()) }, order: { sentAt: "DESC" },
    });
    // One that is still with the agent wakes what stands behind it when it ends.
    if (last?.status === "sent") return null;
    if (!last || hasRested(last, activity, received)) return "report";
    return await this.answeredLast(last, chat) ? "record" : null;
  }

  /**
   * Whether the chat's record shows that the turn of `last` ended: it has that prompt, and its newest message is an answer.
   *
   * ⚠ THE ORDER OF THE RECORD IS THE PROOF, NOT ITS TIMES: a report can be 20 seconds late, but the agent brings those of a session
   * in the order the CLI made them, so an answer to an earlier turn stands before the prompt. A prompt behind the answer began
   * another turn. An interrupted turn has no answer, and a chat connected anew does not have both. OpenCode's plugin reads its
   * messages side by side, so there the order says nothing.
   *
   * ⚠ AN ANSWER IS THE END OF A TURN AS FAR AS THE CLI SAID. Somebody's own hook can make it go on, which only the session shows:
   * the last report has to say idle as well, and the agent looks once more before it types.
   */
  private async answeredLast({ request }: SessionDispatch, { id: conversationId, provider }: Conversation): Promise<boolean> {
    if (!request?.recordedAs || provider === "opencode") return false;
    const messages = this.deps.db.getRepository(ConversationMessage);
    const newest = await messages.findOne({ where: { conversationId }, select: { id: true, role: true }, order: { sequence: "DESC" } });
    return newest?.role === "assistant" && messages.existsBy({ id: request.recordedAs, conversationId });
  }

  /** The last look before a message goes to the agent. The gate every dispatch passes comes after it. */
  async look(row: SessionDispatch): Promise<OutgoingLook> {
    const { hostId, request } = row;
    const id = request?.conversationGuard?.id;
    const chat = id ? await this.deps.db.getRepository(Conversation).findOneBy({ id, disconnectedAt: IsNull() }) : null;
    if (!chat || chat.organizationId !== row.organizationId) return INACTIVE;
    // ⚠ ONLY A REPORT OF THE AGENT THAT IS CONNECTED NOW: an older agent that came back does not know `inlet` and would type.
    const received = this.heard(hostId);
    if (received === null) return { later: "HOST_OFFLINE" };
    const host = await this.deps.db.getRepository(Host).findOneBy({ id: hostId, organizationId: row.organizationId });
    const session = host ? reported(host, chat) : undefined;
    if (!host || (session && !matches(chat, session))) return INACTIVE;
    const key = `${chat.backend}/${chat.sessionKey}`;
    if (!session?.activity) return { later: "INLET_GONE" };
    const way = this.wayIn(row, key, session.activity);
    if ("later" in way) return way;
    const rested = way.typed ? await this.rested(row, chat, session.activity, received) : "report";
    // ⚠ NO REPORT NEED DIFFER ONCE IT HAS RESTED, so each one tries again until the time alone says so (`RESTED_MS`). That holds for
    // the record too: an answer comes a moment before the CLI rests, and the agent may still see it work.
    if (rested !== "report") this.tried.get(hostId)?.delete(key);
    if (!rested) return { later: "INLET_LATER" };
    try {
      if (!(await this.mayStill(row, chat))) return { refuse: "CONVERSATION_ACCESS_LOST", message: "The person who wrote this can no longer use this conversation" };
    } catch (error: unknown) {
      this.logger.warn(`Access of a waiting message could not be read id=${row.id}: ${error instanceof Error ? error.name : "unknown"}`);
      return { later: "INLET_LATER" };
    }
    if (rested === "report") {
      const kept = this.tried.get(hostId) ?? new Map<string, string>();
      kept.set(key, signOf(session.activity));
      this.tried.set(hostId, kept);
    }
    return { go: { cliId: chat.cliId, typed: way.typed } };
  }

  private async mayStill(row: SessionDispatch, chat: Conversation): Promise<boolean> {
    const as = row.request?.as;
    if (!as) return false;
    const { scope, keyId } = as;
    if (!(await this.deps.standing({ userId: row.requestedById, scope, ...(keyId ? { keyId } : {}) }))) return false;
    // As `keySession`: it carries the key, so nothing takes it for the person.
    const session = {
      user: { id: row.requestedById },
      session: { activeOrganizationId: scope.startsWith("personal:") ? null : scope },
      ...(keyId ? { apiKey: { keyId, name: null, tier: "write", scopes: [] } } : {}),
    } as unknown as AuthSession;
    return this.deps.grants(session, chat);
  }

  /** ⚠ ON EVERY REPORT OF EVERY HOST: one read, and only where a message waits and a session that may take it changed since the last try. */
  async noteHeartbeat(hostId: string, sessions: readonly MuxSession[]): Promise<void> {
    const before = this.tried.get(hostId);
    const goneBefore = this.gone.get(hostId);
    const kept = new Map<string, string>();
    const fresh = new Map<string, MuxActivity>();
    const gone = new Map<string, number>();
    this.gone.set(hostId, gone);
    for (const session of sessions) {
      const { activity } = session;
      if (!activity) continue;
      const backend = session.backend ?? "tmux";
      const key = `${backend}/${sessionKeyOf(session, backend)}`;
      if (activity.takesPrompts !== true) gone.set(key, goneBefore?.get(key) ?? this.now());
      if (!mayTake(activity)) continue;
      const sign = signOf(activity);
      if (before?.get(key) === sign) kept.set(key, sign);
      else fresh.set(key, activity);
    }
    if (kept.size > 0) this.tried.set(hostId, kept);
    else this.tried.delete(hostId);
    if (fresh.size === 0 || this.quiet.has(hostId)) return;
    const { changes } = this;
    const waiting = await this.deps.db.getRepository(Dispatches).find({ where: { hostId, status: "queued", request: INLET_ROW }, order: { createdAt: "ASC", id: "ASC" } });
    if (waiting.length === 0 && changes === this.changes) this.quiet.add(hostId);
    for (const row of waiting) {
      const key = `${row.backend}/${row.sessionKey}`;
      const activity = fresh.get(key);
      if (!activity) continue;
      // Only the oldest of a session: the others stand behind it.
      fresh.delete(key);
      if (!("later" in this.wayIn(row, key, activity))) await this.deps.dispatches.retryHeld(row.id);
    }
  }
}

const changedMeanwhile = (): AppException => new AppException("OUTGOING_CHANGED", "This message does not wait any more, so it was not taken back", 409);

/** Takes an ended message out of its chat; false where it is in none of these states any more. */
async function clear(manager: EntityManager, row: SessionDispatch, from: readonly DispatchStatus[] = FINAL, recordedAs?: string): Promise<boolean> {
  return Boolean((await manager.getRepository(Dispatches).update({ id: row.id, status: In(from) }, { request: clearedRequest(row.request, recordedAs) })).affected);
}

/** Takes the ended messages out of their chats that nobody is shown any more, and their text with them. */
export async function expireOutgoing(db: DataSource, now: number): Promise<void> {
  const before = (ms: number): Date => new Date(now - ms);
  await clearAll(db, [
    { status: "done", request: UNCLEARED_ROW, finishedAt: LessThanOrEqual(before(DELIVERED_SHOWN_MS)) },
    { status: In(UNDELIVERED), request: UNCLEARED_ROW, finishedAt: LessThanOrEqual(before(ENDED_SHOWN_MS)) },
  ]);
}

/** The same for what is older than an organization keeps its chats. */
export async function expireOutgoingOf(db: DataSource, organizationId: string, since: Date): Promise<void> {
  await clearAll(db, [{ organizationId, status: In(FINAL), request: UNCLEARED_ROW, createdAt: LessThanOrEqual(since) }]);
}

async function clearAll(db: DataSource, where: Shown): Promise<void> {
  for (const row of await db.getRepository(Dispatches).find({ where })) await clear(db.manager, row);
}

/** Connects the messages with the queue that carries them. One function for the app and its tests: by hand, a half could be left out unseen. */
export function connectOutgoing(
  deps: Omit<OutgoingDeps, "dispatches" | "since"> & { dispatches: SessionDispatchService },
  conversations: { setOutgoing(outgoing: ConversationOutgoing): void; since(organizationId: string): Promise<Date> },
): ConversationOutgoing {
  const outgoing = new ConversationOutgoing({ ...deps, since: (organizationId) => conversations.since(organizationId) });
  deps.dispatches.setOutgoing(outgoing);
  conversations.setOutgoing(outgoing);
  return outgoing;
}
