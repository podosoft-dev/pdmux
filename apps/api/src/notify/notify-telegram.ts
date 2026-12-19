import { randomBytes, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { AppException } from "@podosoft/podokit-contracts";
import { codePoints, DEFAULT_TELEGRAM_API_URL, fitText, TELEGRAM_TEXT_LIMIT } from "./notify-channels";
import { actionReplyOf, CALLBACK_PREFIX, hashToken, type AuditNote, type NotifyLogger, type NotifyService } from "./notify-service";
import { notifyStrings, type NotifyStrings } from "./notify-locale";

// Telegram buttons that decide in the chat. One process at a time reads a bot's
// updates (getUpdates long polling) under a lease in notify_telegram_bots, which
// also keeps the next update offset, so a restart or another replica continues
// where the last reader stopped instead of answering the same press twice. The
// reader runs as a scheduled job: TELEGRAM_POLL_JOB every TELEGRAM_POLL_EVERY_MS,
// each run polling for up to TELEGRAM_POLL_BUDGET_MS. Without a jobs module
// nothing reads updates and buttons stay links.
//
// A Telegram account decides as the app user who linked it: the person creates a
// one-time code in their notification settings and sends `/start <code>` to the
// bot. A press decides through NotifyService.performCallback, the same checks
// and the same single claim as the web link.

export const TELEGRAM_POLL_JOB = "notifier.telegram";
export const TELEGRAM_POLL_EVERY_MS = 10_000;
export const TELEGRAM_POLL_BUDGET_MS = 8_000;
/** Longer than a run, so a reader that died holding it is replaced within a minute. */
export const TELEGRAM_LEASE_MS = 60_000;
export const LINK_CODE_TTL_SECONDS = 10 * 60;
/** A stand-in that answers getUpdates at once is not asked more often than this. */
const MIN_POLL_GAP_MS = 1_000;
const BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 10 * 60_000;
const ANSWER_LIMIT = 200;

type TelegramUser = { id: number; is_bot?: boolean; first_name?: string; username?: string };
type TelegramButton = { text: string; url?: string; callback_data?: string };
type TelegramMessage = {
  message_id: number;
  chat: { id: number; type: string };
  from?: TelegramUser;
  text?: string;
  reply_markup?: { inline_keyboard?: TelegramButton[][] };
};
type TelegramCallback = { id: string; from: TelegramUser; data?: string; message?: TelegramMessage };
export type TelegramUpdate = { update_id: number; message?: TelegramMessage; callback_query?: TelegramCallback };

/** Telegram refused a request; `message` is Telegram's own description, never the URL. */
export class TelegramApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "TelegramApiError";
  }
}

export type TelegramLinkStatus = {
  linked: boolean;
  /** The linked Telegram account's @username or first name. */
  telegramName: string | null;
  linkedAt: string | null;
  /** Whether a Telegram target answers buttons in the chat and a jobs module reads its updates. */
  available: boolean;
  /** Usernames of those bots, for a t.me link. */
  bots: string[];
};

export type TelegramLinkCode = { code: string; expiresAt: string; bots: string[] };

export type TelegramUpdatesOptions = {
  sql: SQL;
  service: NotifyService;
  env?: NodeJS.ProcessEnv;
  logger?: NotifyLogger;
  audit?: (note: AuditNote) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Names this reader in the lease; one per process. */
  owner?: string;
  budgetMs?: number;
};

type BotRow = { updateOffset: number | string; username: string | null; failures: number | string };
type AppUser = { name: string; active: boolean };

function truncate(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`;
}

/**
 * `original` with `line` under it, within Telegram's limit. A text that fits is returned as it
 * was. Otherwise the middle gives way: a last block that holds a link (the links of a message
 * that carries them in its text) stays whole, and so does `line`.
 */
export function closedText(original: string, line: string): string {
  const suffix = `\n\n${line}`;
  const split = original.lastIndexOf("\n\n");
  const tail = split > 0 && original.slice(split + 2).includes("://") ? original.slice(split + 2) : "";
  return fitText({
    title: "",
    message: tail ? original.slice(0, split) : original,
    links: tail ? [tail] : [],
    limit: TELEGRAM_TEXT_LIMIT,
    measure: codePoints,
    compose: (parts) => `${[parts.message, ...parts.links].join("\n\n")}${suffix}`,
  }).text;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Why a request failed, for the log and the admin page: never an error's message, which can carry the URL (and the token). */
function reasonOf(error: unknown): string {
  if (error instanceof TelegramApiError) {
    if (error.status === 409) return "another program reads this bot's updates, or a webhook is set (HTTP 409)";
    return truncate(`HTTP ${error.status}: ${error.message}`, 200);
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" && code ? code : error.name || "Error";
  }
  return "unknown error";
}

const START = /^\/start(?:@[A-Za-z0-9_]+)?(?:\s+(\S+))?\s*$/;
const CODE = /^[A-Za-z0-9_-]{16,64}$/;

export class TelegramUpdates {
  readonly owner: string;
  private readonly sql: SQL;
  private readonly service: NotifyService;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: NotifyLogger;
  private readonly audit: (note: AuditNote) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly budgetMs: number;

  constructor(options: TelegramUpdatesOptions) {
    this.sql = options.sql;
    this.service = options.service;
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? { warn: (meta, message) => console.warn(`[notifier] ${message}`, JSON.stringify(meta)) };
    this.audit = options.audit ?? (() => {});
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.owner = options.owner ?? randomUUID();
    this.budgetMs = options.budgetMs ?? TELEGRAM_POLL_BUDGET_MS;
  }

  private stamp(offsetMs = 0): string {
    return new Date(this.now() + offsetMs).toISOString();
  }

  private async call<T>(token: string, method: string, body: Record<string, unknown>, timeoutMs = 10_000): Promise<T> {
    const base = (this.env.TELEGRAM_API_URL || DEFAULT_TELEGRAM_API_URL).replace(/\/+$/, "");
    const response = await fetch(`${base}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    let parsed: { ok?: unknown; result?: unknown; description?: unknown } = {};
    try {
      parsed = (await response.json()) as typeof parsed;
    } catch {
      /* no JSON body */
    }
    if (!response.ok || parsed.ok !== true) {
      const description = typeof parsed.description === "string" ? parsed.description : response.statusText;
      throw new TelegramApiError(response.status, truncate(description || "request refused", 160));
    }
    return parsed.result as T;
  }

  /** A call whose failure must not stop the reader; logged by reason only. */
  private async tryCall(token: string, method: string, body: Record<string, unknown>): Promise<void> {
    try {
      await this.call(token, method, body);
    } catch (error) {
      this.logger.warn({ method, reason: reasonOf(error) }, "Call Telegram failed");
    }
  }

  // ── Reading updates ───────────────────────────────────────────────────────

  /** One run of the scheduled job: read each interactive bot's updates for a while. */
  async pollOnce(): Promise<void> {
    for (const bot of await this.service.interactiveBots()) await this.pollBot(bot);
  }

  /** Take the bot's lease unless another reader holds it or it is backing off; null when not taken. */
  private async lease(botId: string): Promise<BotRow | null> {
    await this.sql`
      INSERT INTO "notify_telegram_bots" ("botId", "updateOffset", "failures", "updatedAt")
      VALUES (${botId}, ${0}, ${0}, ${this.stamp()})
      ON CONFLICT ("botId") DO NOTHING
    `;
    const now = this.stamp();
    const [row] = await this.sql<BotRow[]>`
      UPDATE "notify_telegram_bots" SET "leaseOwner" = ${this.owner}, "leaseUntil" = ${this.stamp(TELEGRAM_LEASE_MS)}, "updatedAt" = ${now}
      WHERE "botId" = ${botId}
        AND ("leaseOwner" IS NULL OR "leaseUntil" IS NULL OR "leaseUntil" < ${now})
        AND ("backoffUntil" IS NULL OR "backoffUntil" < ${now})
      RETURNING "updateOffset", "username", "failures"
    `;
    return row ?? null;
  }

  /** Persist the next offset while still holding the lease; false when another reader took it. */
  private async saveOffset(botId: string, offset: number): Promise<boolean> {
    const rows = await this.sql<{ botId: string }[]>`
      UPDATE "notify_telegram_bots" SET "updateOffset" = ${offset}, "leaseUntil" = ${this.stamp(TELEGRAM_LEASE_MS)},
        "updatedAt" = ${this.stamp()}
      WHERE "botId" = ${botId} AND "leaseOwner" = ${this.owner}
      RETURNING "botId"
    `;
    return rows.length > 0;
  }

  private async release(botId: string, failures: number, error: unknown): Promise<void> {
    const now = this.stamp();
    if (error === undefined) {
      await this.sql`
        UPDATE "notify_telegram_bots" SET "leaseOwner" = NULL, "leaseUntil" = NULL, "lastPolledAt" = ${now},
          "lastError" = NULL, "failures" = ${0}, "backoffUntil" = NULL, "updatedAt" = ${now}
        WHERE "botId" = ${botId} AND "leaseOwner" = ${this.owner}
      `;
      return;
    }
    const reason = reasonOf(error);
    const backoff = Math.min(BACKOFF_MS * 2 ** failures, MAX_BACKOFF_MS);
    await this.sql`
      UPDATE "notify_telegram_bots" SET "leaseOwner" = NULL, "leaseUntil" = NULL, "lastPolledAt" = ${now},
        "lastError" = ${reason}, "failures" = ${failures + 1}, "backoffUntil" = ${this.stamp(backoff)}, "updatedAt" = ${now}
      WHERE "botId" = ${botId} AND "leaseOwner" = ${this.owner}
    `;
    this.logger.warn({ botId, reason, retryInMs: backoff }, "Read Telegram updates failed");
  }

  private async pollBot(bot: { botId: string; token: string }): Promise<void> {
    const state = await this.lease(bot.botId);
    if (!state) return;
    let offset = Number(state.updateOffset) || 0;
    let error: unknown;
    try {
      if (!state.username) {
        const me = await this.call<{ username?: string }>(bot.token, "getMe", {});
        if (me.username) {
          await this.sql`UPDATE "notify_telegram_bots" SET "username" = ${truncate(me.username, 64)} WHERE "botId" = ${bot.botId}`;
        }
      }
      const deadline = this.now() + this.budgetMs;
      do {
        const started = this.now();
        const wait = Math.max(0, Math.floor((deadline - started) / 1000));
        const updates = await this.call<TelegramUpdate[]>(bot.token, "getUpdates", {
          ...(offset > 0 ? { offset } : {}),
          timeout: wait,
          allowed_updates: ["message", "callback_query"],
        }, (wait + 10) * 1000);
        for (const update of Array.isArray(updates) ? updates : []) {
          if (!Number.isSafeInteger(update.update_id) || update.update_id < offset) continue;
          await this.handle(bot.token, update).catch((failure: unknown) => {
            this.logger.warn({ botId: bot.botId, updateId: update.update_id, reason: reasonOf(failure) }, "Handle Telegram update failed");
          });
          offset = update.update_id + 1;
          if (!(await this.saveOffset(bot.botId, offset))) return;
        }
        const took = this.now() - started;
        if ((!Array.isArray(updates) || updates.length === 0) && took < MIN_POLL_GAP_MS && this.now() + MIN_POLL_GAP_MS < deadline) {
          await this.sleep(MIN_POLL_GAP_MS - took);
        }
      } while (this.now() < deadline);
    } catch (failure) {
      error = failure;
    } finally {
      await this.release(bot.botId, Number(state.failures) || 0, error);
    }
  }

  /** Act on one update. Exposed for tests; the reader calls it in update order. */
  async handle(token: string, update: TelegramUpdate): Promise<void> {
    if (update.callback_query) return this.handleCallback(token, update.callback_query);
    if (update.message?.text) return this.handleMessage(token, update.message);
  }

  // ── Linking ───────────────────────────────────────────────────────────────

  private async handleMessage(token: string, message: TelegramMessage): Promise<void> {
    const match = START.exec((message.text ?? "").trim());
    const from = message.from;
    if (!match || !from || from.is_bot) return;
    const reply = (text: string): Promise<void> =>
      this.tryCall(token, "sendMessage", { chat_id: message.chat.id, text, link_preview_options: { is_disabled: true } });
    const code = match[1];
    const chatStrings = async (): Promise<NotifyStrings> => notifyStrings(await this.service.telegramChatLocale(message.chat.id));
    if (message.chat.type !== "private") {
      // Everyone in the chat has now seen it, and a code links whoever sends it.
      if (code && CODE.test(code)) await this.sql`DELETE FROM "notify_telegram_codes" WHERE "codeHash" = ${hashToken(code)}`;
      if (code) await reply((await chatStrings()).codeExposed);
      return;
    }
    if (!code) {
      await reply((await chatStrings()).startHelp);
      return;
    }
    // Linked, the reply is in the account's language: the chat now resolves to it.
    const name = await this.consumeCode(code, from);
    const strings = await chatStrings();
    await reply(name ? strings.linked(name) : strings.codeInvalid);
  }

  /** Link the sender to the code's user; the code is used up whether or not it is still valid. */
  private async consumeCode(code: string, from: TelegramUser): Promise<string | null> {
    if (!CODE.test(code)) return null;
    const [claimed] = await this.sql<{ userId: string; expiresAt: Date | string }[]>`
      DELETE FROM "notify_telegram_codes" WHERE "codeHash" = ${hashToken(code)} RETURNING "userId", "expiresAt"
    `;
    if (!claimed || new Date(iso(claimed.expiresAt) ?? 0).getTime() <= this.now()) return null;
    const user = await this.appUser(claimed.userId);
    if (!user?.active) return null;
    const telegramUserId = String(from.id);
    const telegramName = truncate(from.username ? `@${from.username}` : from.first_name || telegramUserId, 64);
    await this.sql.begin(async (tx) => {
      await tx`DELETE FROM "notify_telegram_links" WHERE "userId" = ${claimed.userId} OR "telegramUserId" = ${telegramUserId}`;
      await tx`
        INSERT INTO "notify_telegram_links" ("userId", "telegramUserId", "telegramName", "createdAt")
        VALUES (${claimed.userId}, ${telegramUserId}, ${telegramName}, ${this.stamp()})
      `;
    });
    this.audit({
      action: "notifier.telegram.link",
      actorId: claimed.userId,
      targetType: "telegram-account",
      targetId: telegramUserId,
      targetLabel: telegramName,
    });
    return user.name;
  }

  /** A new one-time code for `userId`; earlier unused codes stop working. */
  async createLinkCode(userId: string): Promise<TelegramLinkCode> {
    const code = randomBytes(16).toString("base64url");
    const expiresAt = this.stamp(LINK_CODE_TTL_SECONDS * 1000);
    await this.sql.begin(async (tx) => {
      await tx`DELETE FROM "notify_telegram_codes" WHERE "userId" = ${userId}`;
      await tx`
        INSERT INTO "notify_telegram_codes" ("codeHash", "userId", "expiresAt", "createdAt")
        VALUES (${hashToken(code)}, ${userId}, ${expiresAt}, ${this.stamp()})
      `;
    });
    return { code, expiresAt, bots: await this.botUsernames() };
  }

  async linkStatus(userId: string): Promise<TelegramLinkStatus> {
    const [link] = await this.sql<{ telegramName: string | null; createdAt: Date | string }[]>`
      SELECT "telegramName", "createdAt" FROM "notify_telegram_links" WHERE "userId" = ${userId}
    `;
    const bots = this.service.hasJobs() ? await this.service.interactiveBots() : [];
    return {
      linked: Boolean(link),
      telegramName: link?.telegramName ?? null,
      linkedAt: iso(link?.createdAt),
      available: bots.length > 0,
      bots: await this.botUsernames(bots.map((bot) => bot.botId)),
    };
  }

  async unlink(userId: string): Promise<void> {
    const removed = await this.sql<{ telegramUserId: string; telegramName: string | null }[]>`
      DELETE FROM "notify_telegram_links" WHERE "userId" = ${userId} RETURNING "telegramUserId", "telegramName"
    `;
    await this.sql`DELETE FROM "notify_telegram_codes" WHERE "userId" = ${userId}`;
    for (const row of removed) {
      this.audit({
        action: "notifier.telegram.unlink",
        actorId: userId,
        targetType: "telegram-account",
        targetId: row.telegramUserId,
        targetLabel: row.telegramName ?? row.telegramUserId,
      });
    }
  }

  private async botUsernames(botIds?: string[]): Promise<string[]> {
    const ids = botIds ?? (this.service.hasJobs() ? (await this.service.interactiveBots()).map((bot) => bot.botId) : []);
    if (ids.length === 0) return [];
    const rows = await this.sql<{ botId: string; username: string | null }[]>`
      SELECT "botId", "username" FROM "notify_telegram_bots"
    `;
    return rows.filter((row) => ids.includes(row.botId) && row.username).map((row) => row.username as string);
  }

  /** The app user's display name and whether they may still act (exists, not banned). */
  private async appUser(userId: string): Promise<AppUser | null> {
    let row: Record<string, unknown> | undefined;
    try {
      // SELECT *: the ban columns exist only with the admin plugin.
      [row] = await this.sql<Record<string, unknown>[]>`SELECT * FROM "user" WHERE "id" = ${userId}`;
    } catch {
      return null;
    }
    if (!row) return null;
    const banned = row.banned === true || row.banned === 1 || row.banned === "1";
    const banExpires = row.banExpires ? new Date(row.banExpires as string | Date).getTime() : null;
    const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : "a user";
    return { name: truncate(name, 64), active: !banned || (banExpires !== null && banExpires <= this.now()) };
  }

  // ── Button presses ────────────────────────────────────────────────────────

  // The line added under the message is in the chat's language; a pop-up answer
  // is in the language of the person who pressed, once their account is known.
  private async handleCallback(token: string, query: TelegramCallback): Promise<void> {
    const answer = (text: string, alert = false): Promise<void> =>
      this.tryCall(token, "answerCallbackQuery", { callback_query_id: query.id, text: truncate(text, ANSWER_LIMIT), show_alert: alert });
    const chatLocale = await this.service.telegramChatLocale(query.message?.chat.id ?? query.from.id);
    const chat = notifyStrings(chatLocale);
    const data = query.data ?? "";
    if (!data.startsWith(CALLBACK_PREFIX)) return answer(chat.notHandled, true);
    const callbackId = data.slice(CALLBACK_PREFIX.length);
    const [link] = await this.sql<{ userId: string }[]>`
      SELECT "userId" FROM "notify_telegram_links" WHERE "telegramUserId" = ${String(query.from.id)}
    `;
    if (!link) return answer(chat.linkFirst, true);
    const presser = notifyStrings((await this.service.locales.user(link.userId)) ?? chatLocale);
    const user = await this.appUser(link.userId);
    if (!user?.active) return answer(presser.accountBlocked, true);
    try {
      const view = await this.service.performCallback(callbackId, link.userId, chatLocale);
      await answer(view.result ?? presser.done);
      await this.closeMessage(token, query, chat.decided(view.chosen ?? view.label, user.name));
    } catch (error) {
      if (!(error instanceof AppException)) throw error;
      const reply = actionReplyOf(error);
      if (reply) return answer(reply, true);
      await this.refused(token, query, callbackId, error.code, answer, { chat, presser, chatLocale });
    }
  }

  private async refused(
    token: string,
    query: TelegramCallback,
    callbackId: string,
    code: string,
    answer: (text: string, alert?: boolean) => Promise<void>,
    language: { chat: NotifyStrings; presser: NotifyStrings; chatLocale: string | null },
  ): Promise<void> {
    const { chat, presser } = language;
    if (code === "ACTION_USED") {
      const answered = await this.service.answeredByCallback(callbackId, language.chatLocale);
      if (!answered) return answer(presser.beingAnswered);
      const by = answered.userId ? (await this.appUser(answered.userId))?.name ?? null : null;
      const line = chat.decided(answered.label, by);
      await answer(presser.alreadyAnswered(line));
      return this.closeMessage(token, query, line);
    }
    if (code === "ACTION_EXPIRED") {
      await answer(presser.expired, true);
      return this.closeMessage(token, query, chat.expiredLine);
    }
    return answer(presser.refused[code] ?? presser.cannotTake, true);
  }

  /**
   * Remove the deciding rows (the button and the action's web link, which can now only
   * say the notification was answered) and add `line` under the text. Rows of link
   * buttons only, such as the notification's own url, stay.
   */
  private async closeMessage(token: string, query: TelegramCallback, line: string): Promise<void> {
    const message = query.message;
    if (!message?.chat || !message.message_id) return;
    const original = message.text ?? "";
    if (original.endsWith(line)) return;
    const keep = (message.reply_markup?.inline_keyboard ?? [])
      .filter((row) => row.length > 0 && row.every((button) => Boolean(button.url)));
    await this.tryCall(token, "editMessageText", {
      chat_id: message.chat.id,
      message_id: message.message_id,
      text: closedText(original, line),
      link_preview_options: { is_disabled: true },
      ...(keep.length ? { reply_markup: { inline_keyboard: keep } } : {}),
    });
  }
}
