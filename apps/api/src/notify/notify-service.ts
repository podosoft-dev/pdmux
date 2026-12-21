import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { AppException } from "@podosoft/podokit-contracts";
import { decryptSecret, encryptSecret } from "@podosoft/podokit-auth";
import type { DatabaseProviderName, JobQueue } from "@podosoft/podokit-runtime";
import { NotifyChannelError } from "./notifier";
import {
  isSeverity,
  isTargetChannelType,
  severityRank,
  TARGET_CHANNELS,
  telegramInteractive,
  type Outgoing,
  type OutgoingLink,
  type Severity,
  type TargetChannel,
  type TargetChannelType,
  type TargetSettings,
} from "./notify-channels";
import { isLocaleTag, NotifyLocales, notifyStrings, pickLocale } from "./notify-locale";

// Targeted notifications: `notify()` records one delivery per target the event's
// rules select (an outbox) and hands each to the job queue, which retries with
// backoff, so a restart or a service outage delays a notification instead of
// losing it. Without a job queue a delivery is attempted once, at once.
//
// When the database refuses to store that a message was sent, this process tries
// that again and does not send the message again. After a process that stopped in
// between, the next one does send it again.
//
// What is kept: a delivery's title, status, attempts and last error, for the
// delivery log. Its message and links are cleared once it is sent or has failed.

export const DELIVER_JOB = "notifier.deliver";
export const SWEEP_JOB = "notifier.sweep";
/** The queue the BullMQ worker process uses to hand a notification to the API process. */
export const NOTIFY_JOB = "notifier.notify";
export const DELIVERY_ATTEMPTS = 5;
export const DELIVERY_BACKOFF_MS = 5_000;
export const DELIVERY_TIMEOUT_MS = 10_000;
export const DELIVERY_RETENTION_DAYS = 30;
export const ACTION_TTL_SECONDS = 24 * 60 * 60;
export const MAX_ACTION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_TARGETS = 100;
export const MAX_RULES = 200;
/** Starts a Telegram button's callback data; a short random id of the action follows. */
export const CALLBACK_PREFIX = "pkn:";
/** The wait before storing again that a delivery was sent, doubled each time up to the maximum. */
const RECORD_RETRY_MS = 250;
const MAX_RECORD_RETRY_MS = 10_000;
/** Far longer than every retry's backoff together (5 + 10 + 20 + 40 seconds). */
export const STALE_DELIVERY_MS = 30 * 60_000;

const EVENT_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,127}$/;
const RULE_PATTERN = /^(\*|[a-z0-9*][a-z0-9_.:*-]{0,127})$/;
const HANDLER_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
const TITLE_LIMIT = 250;
const MESSAGE_LIMIT = 4000;

// ── Public shapes ───────────────────────────────────────────────────────────

export type NotifyActionRequest = {
  /** The handler registered with `setNotifyActionHandler`, e.g. "order.approve". */
  handler: string;
  label: string;
  /** `label` in other languages, by locale, e.g. `{ ko: "승인" }`. */
  labels?: Record<string, string>;
  /** Given to the handler when a person confirms the action; keep it small (ids, not records). */
  payload?: unknown;
  style?: "primary" | "danger";
};

export type NotifyRequest = {
  /** What happened, e.g. "order.failed". Rules match it; letters, digits and `._:-`. */
  event: string;
  severity?: Severity;
  title: string;
  message: string;
  url?: string;
  urlTitle?: string;
  /** With a rule's throttle, at most one delivery per target and key in that window. */
  dedupeKey?: string;
  /** Target names to send to instead of the rules. */
  targets?: string[];
  /** Buttons that open a confirmation page; a person must be signed in to use one. */
  actions?: NotifyActionRequest[];
  actionTtlSeconds?: number;
  /**
   * The text in other languages, by locale (`{ ko: { title, message } }`). Each
   * target gets the entry for its language (see NotifyLocales), else the fields above.
   */
  localized?: Record<string, LocalizedNotification>;
  /**
   * The sender already cut `message`. Every channel then ends the text with its
   * "cut short" sentence, once, and the sender does not write one itself.
   */
  truncated?: boolean;
};

/** A notification's text in one language. */
export type LocalizedNotification = { title: string; message: string; urlTitle?: string };

export type NotifyOutcome = { deliveryIds: string[]; throttled: number };

/** How a Telegram target that answers buttons in the chat is doing. */
export type InteractiveStatus = {
  /** Whether a jobs module runs the update reader; without one, messages carry the web links only. */
  available: boolean;
  botUsername: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
};

export type TargetView = {
  id: string;
  name: string;
  channel: TargetChannelType;
  enabled: boolean;
  /** Non-secret settings; `locale` (every channel) names the language, empty for automatic. */
  settings: TargetSettings;
  /** Which secret settings are stored; secrets are never returned. */
  secrets: Record<string, boolean>;
  /** Set for a Telegram target whose buttons decide in the chat. */
  interactive?: InteractiveStatus;
  createdAt: string;
  updatedAt: string;
};

export type TargetInput = {
  name?: string;
  channel?: string;
  enabled?: boolean;
  /** A secret left out or empty keeps its stored value; null removes it. */
  settings?: Record<string, string | null>;
};

export type RuleView = {
  id: string;
  event: string;
  targetId: string;
  minSeverity: Severity;
  throttleSeconds: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type RuleInput = Partial<Pick<RuleView, "event" | "targetId" | "minSeverity" | "throttleSeconds" | "enabled">>;

export type DeliveryStatus = "queued" | "sent" | "failed";

export type DeliveryView = {
  id: string;
  event: string;
  severity: Severity;
  targetId: string | null;
  targetName: string;
  channel: string;
  status: DeliveryStatus;
  attempts: number;
  title: string;
  lastError: string | null;
  createdAt: string;
  sentAt: string | null;
};

export type ActionState = "ready" | "used" | "expired";

export type ActionView = {
  title: string;
  label: string;
  style: "primary" | "danger" | null;
  state: ActionState;
  /** The label chosen in this group, once one was. */
  chosen: string | null;
  result: string | null;
};

export type NotifyActionContext = {
  userId: string;
  payload: unknown;
  label: string;
  /** Where the person answered: the signed link page, or a button in a Telegram chat. */
  via: "link" | "telegram";
};

export interface NotifyActionHandler {
  /** Whether this person may take the action. Defaults to any signed-in person. */
  authorize?(context: NotifyActionContext): boolean | Promise<boolean>;
  /**
   * Do it. The returned text is shown to the person. Make it safe to run again after a failure.
   * When it cannot be done, such as when it was already settled some other way, throw
   * `refuseAction(text)`: the person reads `text` and the notification stays unanswered.
   */
  run(context: NotifyActionContext): string | void | Promise<string | void>;
}

const REPLY_LIMIT = 200;

/**
 * A handler's refusal with words for the person who pressed, in the language the handler
 * chose: the link page and the Telegram chat show `reply` instead of a generic failure.
 */
export function refuseAction(reply: string, code = "ACTION_REFUSED", statusCode = 409): AppException {
  const text = truncate(reply, REPLY_LIMIT);
  return new AppException(code, text, statusCode, { reply: text });
}

/** The words a handler refused with, when it used `refuseAction`. */
export function actionReplyOf(error: unknown): string | null {
  if (!(error instanceof AppException)) return null;
  const details: unknown = error.details;
  if (typeof details !== "object" || details === null || !("reply" in details)) return null;
  return typeof details.reply === "string" && details.reply ? details.reply : null;
}

export type AuditNote = {
  action: string;
  actorId: string | null;
  targetType: string;
  targetId: string;
  targetLabel: string;
  metadata?: Record<string, unknown>;
};

export type NotifyLogger = { warn(meta: Record<string, unknown>, message: string): void };

// ── Helpers ─────────────────────────────────────────────────────────────────

function registerHandler(map: Map<string, NotifyActionHandler>, name: string, handler: NotifyActionHandler | null): void {
  if (!HANDLER_PATTERN.test(name)) throw new Error(`Invalid notification action handler name: ${name}`);
  if (handler) map.set(name, handler);
  else map.delete(name);
}

function truncate(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`;
}

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function bool(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function json<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function invalid(message: string): never {
  throw new AppException("VALIDATION_ERROR", message, 400);
}

/** The entries of a per-locale map; throws for a key that is not a language tag. */
function localeEntries<T>(map: Record<string, T> | undefined, name: string): Array<[string, T]> {
  if (map === undefined) return [];
  if (typeof map !== "object" || map === null || Array.isArray(map)) invalid(`${name} must map locales to values`);
  const entries = Object.entries(map);
  if (entries.length > 20) invalid(`${name} may name at most 20 locales`);
  for (const [locale] of entries) if (!isLocaleTag(locale)) invalid(`${name} keys must be language tags such as "ko"`);
  return entries;
}

/** `*` matches any run of characters, dots included; everything else is literal. */
export function eventMatches(pattern: string, event: string): boolean {
  if (pattern === "*") return true;
  // ⚠ NOT A REGULAR EXPRESSION. Each `*` used to become `.*` and the rule ran on the main thread:
  // a 13-character rule such as `a*-*-*-*-*-*x` took 20 s on a valid 128-character name. This walks
  // the two strings once, remembering only the last `*`, so the work is at most rule length times
  // name length. `*` still matches any run except a line break, as `.` did.
  const parts = pattern.split("*");
  if (parts.length === 1) return pattern === event;
  const first = parts[0] as string;
  const last = parts[parts.length - 1] as string;
  if (event.length < first.length + last.length || !event.startsWith(first) || !event.endsWith(last)) return false;
  let at = first.length;
  const end = event.length - last.length;
  for (let index = 1; index < parts.length - 1; index++) {
    const part = parts[index] as string;
    const found = event.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  // Every stretch a `*` covers must hold no line break.
  return !/[\n\r\u2028\u2029]/.test(event.slice(first.length, end));
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The web origin links point at: NOTIFY_LINK_ORIGIN, else the first CORS_ORIGIN. */
export function notifyLinkOrigin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.NOTIFY_LINK_ORIGIN?.trim() || (env.CORS_ORIGIN ?? "http://localhost:5001").split(",")[0]?.trim();
  return (configured || "http://localhost:5001").replace(/\/+$/, "");
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

const EMAIL = /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/;

type TargetRow = {
  id: string;
  name: string;
  channel: string;
  enabled: unknown;
  settings: unknown;
  secrets: unknown;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type RuleRow = {
  id: string;
  event: string;
  targetId: string;
  minSeverity: string;
  throttleSeconds: number | string;
  enabled: unknown;
  createdAt: Date | string;
  updatedAt: Date | string;
};

type DeliveryRow = {
  id: string;
  event: string;
  severity: string;
  targetId: string | null;
  targetName: string;
  channel: string;
  status: string;
  attempts: number | string;
  title: string;
  payload: unknown;
  dedupeKey: string | null;
  lastError: string | null;
  createdAt: Date | string;
  sentAt: Date | string | null;
};

type ActionRow = {
  id: string;
  callbackId: string | null;
  groupId: string;
  handler: string;
  label: string;
  title: string;
  style: string | null;
  payload: unknown;
  expiresAt: Date | string;
  usedAt: Date | string | null;
  usedBy: string | null;
  result: string | null;
  /** JSON `{ [locale]: { title, label } }` from the request's `localized` and `labels`. */
  localized: unknown;
};

type ActionText = { title?: string; label?: string };

type DeliveryPayload = { message: string; links: OutgoingLink[]; locale?: string | null; truncated?: boolean };

/** A row's title and label in `locale`, else as sent. */
function actionText(row: ActionRow, locale: string | null | undefined): { title: string; label: string } {
  const text = pickLocale(json<Record<string, ActionText>>(row.localized, {}), locale);
  return { title: text?.title ?? row.title, label: text?.label ?? row.label };
}

/** Each language the request has text for, with the title and labels of its actions. */
function actionTexts(request: NotifyRequest, action: NotifyActionRequest): Record<string, ActionText> {
  const locales = new Set([...Object.keys(request.localized ?? {}), ...Object.keys(action.labels ?? {})]);
  const texts: Record<string, ActionText> = {};
  for (const locale of locales) {
    const title = request.localized?.[locale]?.title?.trim();
    const label = action.labels?.[locale]?.trim();
    texts[locale] = {
      ...(title ? { title: truncate(title, TITLE_LIMIT) } : {}),
      ...(label ? { label } : {}),
    };
  }
  return texts;
}

/** The bot's id: the number before the colon of its token. */
export function telegramBotId(token: string): string | null {
  const match = /^(\d{1,20}):[A-Za-z0-9_-]{20,}$/.exec(token.trim());
  return match?.[1] ?? null;
}

type BotStateRow = { botId: string; username: string | null; lastPolledAt: Date | string | null; lastError: string | null };

function targetView(row: TargetRow): TargetView {
  const channel = isTargetChannelType(row.channel) ? row.channel : "webhook";
  const secrets = json<Record<string, string>>(row.secrets, {});
  const secretKeys = TARGET_CHANNELS[channel].fields.filter((field) => field.kind === "secret").map((field) => field.key);
  return {
    id: row.id,
    name: row.name,
    channel,
    enabled: bool(row.enabled),
    settings: json<TargetSettings>(row.settings, {}),
    secrets: Object.fromEntries(secretKeys.map((key) => [key, Boolean(secrets[key])])),
    createdAt: iso(row.createdAt) ?? "",
    updatedAt: iso(row.updatedAt) ?? "",
  };
}

function ruleView(row: RuleRow): RuleView {
  return {
    id: row.id,
    event: row.event,
    targetId: row.targetId,
    minSeverity: isSeverity(row.minSeverity) ? row.minSeverity : "info",
    throttleSeconds: Number(row.throttleSeconds) || 0,
    enabled: bool(row.enabled),
    createdAt: iso(row.createdAt) ?? "",
    updatedAt: iso(row.updatedAt) ?? "",
  };
}

function deliveryView(row: DeliveryRow): DeliveryView {
  return {
    id: row.id,
    event: row.event,
    severity: isSeverity(row.severity) ? row.severity : "info",
    targetId: row.targetId,
    targetName: row.targetName,
    channel: row.channel,
    status: row.status === "sent" || row.status === "failed" ? row.status : "queued",
    attempts: Number(row.attempts) || 0,
    title: row.title,
    lastError: row.lastError,
    createdAt: iso(row.createdAt) ?? "",
    sentAt: iso(row.sentAt),
  };
}

/** Whether another attempt could succeed: timeouts, network failures, 429 and 5xx. */
export function isRetryable(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof NotifyChannelError) return error.retryable;
  return true;
}

function reasonOf(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return "timeout";
  if (error instanceof NotifyChannelError) return truncate(error.message, 200);
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    // Never the message: a network error can carry the URL, and a URL can carry a token.
    return typeof code === "string" && code ? code : error.name || "Error";
  }
  return "unknown error";
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<{ value?: T; error?: unknown; signal: AbortSignal }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let release = (): void => {};
  const abandon = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(new NotifyChannelError("timeout", { retryable: true }));
    signal.addEventListener("abort", onAbort, { once: true });
    release = () => signal.removeEventListener("abort", onAbort);
  });
  try {
    const running = Promise.resolve().then(() => run(signal));
    running.catch(() => {});
    return { value: await Promise.race([running, abandon]), signal };
  } catch (error) {
    return { error, signal };
  } finally {
    release();
  }
}

/** Waits without keeping the process alive. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => void setTimeout(resolve, ms).unref?.());
}

// ── The service ─────────────────────────────────────────────────────────────

export type NotifyServiceOptions = {
  sql: SQL;
  provider?: DatabaseProviderName;
  /** Resolved on use, so a jobs module configured after this one is still found. */
  jobs?: () => JobQueue | null | undefined;
  env?: NodeJS.ProcessEnv;
  logger?: NotifyLogger;
  audit?: (note: AuditNote) => void;
  now?: () => number;
  channels?: Record<string, TargetChannel>;
  timeoutMs?: number;
  /** Defaults to the registry `setNotifyActionHandler` fills. */
  actionHandlers?: Map<string, NotifyActionHandler>;
};

/** Action handlers by name; filled by `setNotifyActionHandler` at any point during startup. */
const actionHandlers = new Map<string, NotifyActionHandler>();

export class NotifyService {
  private readonly sql: SQL;
  private readonly jobs: () => JobQueue | null | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger: NotifyLogger;
  private readonly audit: (note: AuditNote) => void;
  private readonly now: () => number;
  private readonly channels: Record<string, TargetChannel>;
  private readonly timeoutMs: number;
  private readonly handlers: Map<string, NotifyActionHandler>;
  /** Which language each target, chat, and account uses. */
  readonly locales: NotifyLocales;
  private targetsChanged: () => void = () => {};
  /** Deliveries this process has sent and could not record yet. */
  private readonly unrecorded = new Set<string>();

  constructor(options: NotifyServiceOptions) {
    this.sql = options.sql;
    this.jobs = options.jobs ?? (() => null);
    this.env = options.env ?? process.env;
    this.logger = options.logger ?? { warn: (meta, message) => console.warn(`[notifier] ${message}`, JSON.stringify(meta)) };
    this.audit = options.audit ?? (() => {});
    this.now = options.now ?? Date.now;
    this.channels = options.channels ?? TARGET_CHANNELS;
    this.timeoutMs = options.timeoutMs ?? DELIVERY_TIMEOUT_MS;
    this.handlers = options.actionHandlers ?? actionHandlers;
    this.locales = new NotifyLocales(options.sql);
  }

  /** The language of a Telegram chat the notifier writes to (see NotifyLocales.telegramChat). */
  async telegramChatLocale(chatId: string | number): Promise<string | null> {
    const rows = await this.sql<TargetRow[]>`
      SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt"
      FROM "notify_targets" WHERE "channel" = ${"telegram"}
    `;
    return this.locales.telegramChat(chatId, rows.map((row) => ({ channel: row.channel, settings: json<TargetSettings>(row.settings, {}) })));
  }

  private stamp(): string {
    return new Date(this.now()).toISOString();
  }

  /** Called after a target is added, changed, or removed (the Telegram reader starts or stops). */
  onTargetsChanged(listener: () => void): void {
    this.targetsChanged = listener;
  }

  /** Whether a jobs module is configured; Telegram buttons decide in the chat only with one. */
  hasJobs(): boolean {
    return Boolean(this.jobs());
  }

  /** The bots of enabled Telegram targets whose buttons decide in the chat, once per bot. */
  async interactiveBots(): Promise<Array<{ botId: string; token: string }>> {
    const rows = await this.sql<TargetRow[]>`
      SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt"
      FROM "notify_targets" WHERE "channel" = ${"telegram"} ORDER BY "updatedAt" DESC
    `;
    const bots = new Map<string, string>();
    for (const row of rows) {
      if (!bool(row.enabled) || !telegramInteractive(json<TargetSettings>(row.settings, {}))) continue;
      const token = (await this.decryptedSettings(row).catch(() => ({} as TargetSettings))).botToken?.trim() ?? "";
      const botId = telegramBotId(token);
      if (botId && !bots.has(botId)) bots.set(botId, token);
    }
    return [...bots].map(([botId, token]) => ({ botId, token }));
  }

  // ── Actions ───────────────────────────────────────────────────────────────

  setActionHandler(name: string, handler: NotifyActionHandler | null): void {
    registerHandler(this.handlers, name, handler);
  }

  private async actionByToken(token: string): Promise<ActionRow | null> {
    if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
    const [row] = await this.sql<ActionRow[]>`
      SELECT "id", "callbackId", "groupId", "handler", "label", "title", "style", "payload", "expiresAt", "usedAt", "usedBy", "result",
             "localized"
      FROM "notify_actions" WHERE "tokenHash" = ${hashToken(token)}
    `;
    return row ?? null;
  }

  private async chosenIn(groupId: string): Promise<ActionRow | null> {
    const [row] = await this.sql<ActionRow[]>`
      SELECT "id", "callbackId", "groupId", "handler", "label", "title", "style", "payload", "expiresAt", "usedAt", "usedBy", "result",
             "localized"
      FROM "notify_actions" WHERE "groupId" = ${groupId} AND "result" IS NOT NULL
    `;
    return row ?? null;
  }

  private stateOf(row: ActionRow): ActionState {
    if (row.usedAt !== null) return "used";
    if (new Date(iso(row.expiresAt) ?? 0).getTime() <= this.now()) return "expired";
    return "ready";
  }

  /** What the link behind `token` does, with the app's text in `locale` when it sent some. */
  async describeAction(token: string, locale?: string | null): Promise<ActionView> {
    const row = await this.actionByToken(token);
    if (!row) throw new AppException("ACTION_NOT_FOUND", "This link is not valid", 404);
    const state = this.stateOf(row);
    const chosen = state === "used" ? await this.chosenIn(row.groupId) : null;
    return {
      ...actionText(row, locale),
      style: row.style === "primary" || row.style === "danger" ? row.style : null,
      state,
      chosen: chosen ? actionText(chosen, locale).label : null,
      result: chosen?.result ?? null,
    };
  }

  /**
   * Take the action behind `token` as `userId`. One action per notification: the
   * first confirmed choice claims its whole group, so "Approve" and "Reject" cannot
   * both run. A handler that fails releases the claim, so the person can try again.
   */
  async performAction(token: string, userId: string, locale?: string | null): Promise<ActionView> {
    const row = await this.actionByToken(token);
    if (!row) throw new AppException("ACTION_NOT_FOUND", "This link is not valid", 404);
    return this.decide(row, userId, "link", locale);
  }

  private async actionByCallback(callbackId: string): Promise<ActionRow | null> {
    if (!/^[A-Za-z0-9_-]{8,24}$/.test(callbackId)) return null;
    const [row] = await this.sql<ActionRow[]>`
      SELECT "id", "callbackId", "groupId", "handler", "label", "title", "style", "payload", "expiresAt", "usedAt", "usedBy", "result",
             "localized"
      FROM "notify_actions" WHERE "callbackId" = ${callbackId}
    `;
    return row ?? null;
  }

  /**
   * Take the action behind a Telegram button's callback id as `userId`, the app
   * user the pressing Telegram account is linked to. The same checks and the same
   * single claim as `performAction`, so a link and a button decide once in total.
   */
  async performCallback(callbackId: string, userId: string, locale?: string | null): Promise<ActionView> {
    const row = await this.actionByCallback(callbackId);
    if (!row) throw new AppException("ACTION_NOT_FOUND", "This button is no longer valid", 404);
    return this.decide(row, userId, "telegram", locale);
  }

  /** The choice that answered the notification behind a callback id, once one did. */
  async answeredByCallback(
    callbackId: string,
    locale?: string | null,
  ): Promise<{ label: string; userId: string | null; title: string } | null> {
    const row = await this.actionByCallback(callbackId);
    if (!row) return null;
    const chosen = await this.chosenIn(row.groupId);
    return chosen ? { label: actionText(chosen, locale).label, userId: chosen.usedBy, title: actionText(row, locale).title } : null;
  }

  private async decide(row: ActionRow, userId: string, via: "link" | "telegram", locale?: string | null): Promise<ActionView> {
    const state = this.stateOf(row);
    if (state === "used") throw new AppException("ACTION_USED", "This notification was already answered", 409);
    if (state === "expired") throw new AppException("ACTION_EXPIRED", "This link has expired", 410);
    const handler = this.handlers.get(row.handler);
    if (!handler) throw new AppException("ACTION_UNAVAILABLE", "This action is not available on this server", 503);
    const context: NotifyActionContext = { userId, payload: json<unknown>(row.payload, null), label: row.label, via };
    if (handler.authorize && !(await handler.authorize(context))) {
      throw new AppException("ACTION_FORBIDDEN", "You may not take this action", 403);
    }
    const at = this.stamp();
    const claimed = await this.sql<{ id: string }[]>`
      UPDATE "notify_actions" SET "usedAt" = ${at}, "usedBy" = ${userId}
      WHERE "groupId" = ${row.groupId} AND "usedAt" IS NULL
      RETURNING "id"
    `;
    if (claimed.length === 0) throw new AppException("ACTION_USED", "This notification was already answered", 409);
    let result: string;
    try {
      result = truncate((await handler.run(context)) || "Done", 200);
    } catch (error) {
      await this.sql`UPDATE "notify_actions" SET "usedAt" = NULL, "usedBy" = NULL WHERE "groupId" = ${row.groupId}`;
      if (error instanceof AppException) throw error;
      this.logger.warn({ handler: row.handler, reason: reasonOf(error) }, "Run notification action failed");
      throw new AppException("ACTION_FAILED", "The action failed; try again", 502);
    }
    await this.sql`UPDATE "notify_actions" SET "result" = ${result} WHERE "id" = ${row.id}`;
    this.audit({
      action: "notifier.action",
      actorId: userId,
      targetType: "notification-action",
      targetId: row.id,
      targetLabel: row.label,
      metadata: { handler: row.handler, via },
    });
    const text = actionText(row, locale);
    return { ...text, style: null, state: "used", chosen: text.label, result };
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  private validateRequest(request: NotifyRequest): void {
    if (!EVENT_PATTERN.test(request.event)) invalid("event must be lowercase letters, digits and ._:- (at most 128)");
    if (request.severity !== undefined && !isSeverity(request.severity)) invalid("severity must be info, warning or critical");
    if (typeof request.title !== "string" || typeof request.message !== "string") invalid("title and message are required");
    if (request.truncated !== undefined && typeof request.truncated !== "boolean") invalid("truncated must be true or false");
    if (request.url !== undefined && !isHttpUrl(request.url)) invalid("url must be an http(s) URL");
    if (request.dedupeKey !== undefined && (request.dedupeKey.length === 0 || request.dedupeKey.length > 200)) {
      invalid("dedupeKey must be 1 to 200 characters");
    }
    const ttl = request.actionTtlSeconds;
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl < 60 || ttl > MAX_ACTION_TTL_SECONDS)) {
      invalid(`actionTtlSeconds must be a whole number from 60 to ${MAX_ACTION_TTL_SECONDS}`);
    }
    for (const action of request.actions ?? []) {
      if (!this.handlers.has(action.handler)) invalid(`no notification action handler named ${action.handler}`);
      if (!action.label.trim() || action.label.length > 80) invalid("an action label must be 1 to 80 characters");
      for (const [locale, label] of localeEntries(action.labels, "labels")) {
        if (typeof label !== "string" || !label.trim() || label.length > 80) {
          invalid(`an action label for ${locale} must be 1 to 80 characters`);
        }
      }
    }
    if ((request.actions?.length ?? 0) > 5) invalid("at most five actions");
    for (const [locale, text] of localeEntries(request.localized, "localized")) {
      if (typeof text !== "object" || text === null || typeof text.title !== "string" || typeof text.message !== "string") {
        invalid(`localized.${locale} needs a title and a message`);
      }
      if (text.urlTitle !== undefined && typeof text.urlTitle !== "string") invalid(`localized.${locale}.urlTitle must be a string`);
    }
  }

  private async selectTargets(request: NotifyRequest, severity: Severity): Promise<Array<{ target: TargetRow; throttle: number }>> {
    const targets = await this.sql<TargetRow[]>`
      SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt" FROM "notify_targets"
    `;
    const enabled = targets.filter((target) => bool(target.enabled));
    if (request.targets) {
      return enabled.filter((target) => request.targets?.includes(target.name)).map((target) => ({ target, throttle: 0 }));
    }
    const rules = await this.sql<RuleRow[]>`
      SELECT "id", "event", "targetId", "minSeverity", "throttleSeconds", "enabled", "createdAt", "updatedAt" FROM "notify_rules"
    `;
    const throttles = new Map<string, number>();
    for (const rule of rules.map(ruleView)) {
      if (!rule.enabled || !eventMatches(rule.event, request.event)) continue;
      if (severityRank(severity) < severityRank(rule.minSeverity)) continue;
      throttles.set(rule.targetId, Math.max(throttles.get(rule.targetId) ?? 0, rule.throttleSeconds));
    }
    return enabled.filter((target) => throttles.has(target.id))
      .map((target) => ({ target, throttle: throttles.get(target.id) ?? 0 }));
  }

  private async throttled(targetId: string, dedupeKey: string | undefined, seconds: number): Promise<boolean> {
    if (!dedupeKey || seconds <= 0) return false;
    const since = new Date(this.now() - seconds * 1000).toISOString();
    const [row] = await this.sql<{ id: string }[]>`
      SELECT "id" FROM "notify_deliveries"
      WHERE "targetId" = ${targetId} AND "dedupeKey" = ${dedupeKey} AND "createdAt" > ${since}
      LIMIT 1
    `;
    return Boolean(row);
  }

  /** The links of the request's actions, and what stores the rows that make them work. */
  private actionLinks(
    request: NotifyRequest,
    title: string,
  ): { links: Array<{ link: OutgoingLink; labels: Record<string, string> }>; store: Array<(sql: SQL) => Promise<unknown>> } {
    const store: Array<(sql: SQL) => Promise<unknown>> = [];
    if (!request.actions?.length) return { links: [], store };
    const groupId = randomUUID();
    const expiresAt = new Date(this.now() + (request.actionTtlSeconds ?? ACTION_TTL_SECONDS) * 1000).toISOString();
    const origin = notifyLinkOrigin(this.env);
    const links: Array<{ link: OutgoingLink; labels: Record<string, string> }> = [];
    for (const action of request.actions) {
      const token = randomBytes(24).toString("base64url");
      const texts = actionTexts(request, action);
      // A Telegram button carries this instead of the token: 16 characters that
      // name the action row and nothing else (Telegram allows 64 bytes).
      const callbackId = randomBytes(12).toString("base64url");
      const createdAt = this.stamp();
      store.push((sql) => sql`
        INSERT INTO "notify_actions"
          ("id", "tokenHash", "callbackId", "groupId", "handler", "label", "title", "style", "payload", "expiresAt", "createdAt",
           "localized")
        VALUES (${randomUUID()}, ${hashToken(token)}, ${callbackId}, ${groupId}, ${action.handler}, ${action.label.trim()}, ${title},
          ${action.style ?? null}, ${JSON.stringify(action.payload ?? null)}, ${expiresAt}, ${createdAt},
          ${Object.keys(texts).length ? JSON.stringify(texts) : null})
      `);
      links.push({
        link: {
          label: action.label.trim(),
          url: `${origin}/notify/a/${token}`,
          ...(action.style ? { style: action.style } : {}),
          callback: `${CALLBACK_PREFIX}${callbackId}`,
        },
        labels: Object.fromEntries(Object.entries(texts).flatMap(([locale, text]) => text.label ? [[locale, text.label]] : [])),
      });
    }
    return { links, store };
  }

  /**
   * Record a delivery for each target the rules (or `request.targets`) select, and
   * queue them once all are stored. Throws for an invalid request, and when the
   * database refuses: nothing is stored then, so calling it again reaches no target
   * twice. Delivery problems are recorded on the delivery and logged, never thrown.
   */
  async notify(request: NotifyRequest): Promise<NotifyOutcome> {
    this.validateRequest(request);
    const severity = request.severity ?? "info";
    const title = truncate(request.title.trim() || "Notification", TITLE_LIMIT);
    const selected = await this.selectTargets(request, severity);
    const chosen: TargetRow[] = [];
    let throttled = 0;
    for (const { target, throttle } of selected) {
      if (await this.throttled(target.id, request.dedupeKey, throttle)) throttled += 1;
      else chosen.push(target);
    }
    if (chosen.length === 0) return { deliveryIds: [], throttled };
    const { links: actions, store } = this.actionLinks(request, title);
    // Each target gets the request's text in its language (or as sent), so the
    // title, message and links are worked out per delivery.
    let site: Promise<string | null> | undefined;
    const siteLocale = (): Promise<string | null> => (site ??= this.locales.site());
    const deliveryIds: string[] = [];
    for (const target of chosen) {
      const locale = await this.locales.target({ channel: target.channel, settings: json<TargetSettings>(target.settings, {}) }, siteLocale);
      const strings = notifyStrings(locale);
      const text = pickLocale(request.localized, locale);
      const localTitle = truncate(text?.title.trim() || request.title.trim() || strings.untitled, TITLE_LIMIT);
      const fullMessage = (text?.message ?? request.message).trim() || localTitle;
      const message = truncate(fullMessage, MESSAGE_LIMIT);
      // Cut here or by the sender: the channels say so.
      const truncated = request.truncated === true || message !== fullMessage;
      const links: OutgoingLink[] = [];
      if (request.url) {
        links.push({ label: truncate((text?.urlTitle ?? request.urlTitle)?.trim() || strings.open, 80), url: request.url });
      }
      for (const action of actions) links.push({ ...action.link, label: pickLocale(action.labels, locale) ?? action.link.label });
      const payload = JSON.stringify({ message, links, locale, ...(truncated ? { truncated } : {}) } satisfies DeliveryPayload);
      const id = randomUUID();
      const at = this.stamp();
      store.push((sql) => sql`
        INSERT INTO "notify_deliveries"
          ("id", "event", "severity", "targetId", "targetName", "channel", "status", "attempts", "title", "payload",
           "dedupeKey", "lastError", "createdAt", "updatedAt", "sentAt")
        VALUES (${id}, ${request.event}, ${severity}, ${target.id}, ${target.name}, ${target.channel}, ${"queued"}, ${0},
          ${localTitle}, ${payload}, ${request.dedupeKey ?? null}, ${null}, ${at}, ${at}, ${null})
      `);
      deliveryIds.push(id);
    }
    await this.sql.begin(async (tx) => {
      for (const insert of store) await insert(tx);
    });
    // A process that stops before all are queued leaves the rest to `sweep`.
    for (const id of deliveryIds) await this.dispatch(id);
    return { deliveryIds, throttled };
  }

  private async dispatch(id: string): Promise<void> {
    const jobs = this.jobs();
    if (jobs) {
      try {
        await jobs.enqueue(DELIVER_JOB, { id }, {
          attempts: DELIVERY_ATTEMPTS,
          backoff: { type: "exponential", delayMs: DELIVERY_BACKOFF_MS },
          // The delivery log lives in notify_deliveries, so the queue keeps no finished
          // jobs. The local queue would also add no job for a delivery whose failed job
          // it keeps, so `sweep` could not queue that delivery again.
          keepCompleted: 0,
          keepFailed: 0,
          deduplicationKey: `${DELIVER_JOB}:${id}`,
        });
        return;
      } catch (error) {
        // The queue is down: try once now rather than leave the delivery waiting for nobody.
        this.logger.warn({ deliveryId: id, reason: reasonOf(error) }, "Queue notification delivery failed; delivering now");
      }
    }
    void this.deliver(id, { final: true }).catch(() => {});
  }

  private async decryptedSettings(target: TargetRow): Promise<TargetSettings> {
    const settings = { ...json<TargetSettings>(target.settings, {}) };
    for (const [key, sealed] of Object.entries(json<Record<string, string>>(target.secrets, {}))) {
      if (!sealed) continue;
      try {
        settings[key] = decryptSecret(sealed);
      } catch {
        throw new NotifyChannelError("cannot decrypt a stored secret; check BETTER_AUTH_SECRET");
      }
    }
    return settings;
  }

  /**
   * Attempt delivery `id` once. Throws when the queue should try again; returns
   * once it is sent or has failed for good (or was already finished).
   */
  async deliver(id: string, options: { final?: boolean } = {}): Promise<void> {
    try {
      await this.attempt(id, options);
    } catch (error) {
      // What a channel answered is on the delivery. Anything else, such as a refused
      // query, is told here, because the queue does not keep the job that failed of it.
      if (!(error instanceof NotifyChannelError)) {
        this.logger.warn({ deliveryId: id, reason: reasonOf(error) }, "Attempt notification delivery failed");
      }
      throw error;
    }
  }

  private async attempt(id: string, options: { final?: boolean }): Promise<void> {
    if (this.unrecorded.has(id)) return;
    const [row] = await this.sql<DeliveryRow[]>`
      SELECT "id", "event", "severity", "targetId", "targetName", "channel", "status", "attempts", "title", "payload",
             "dedupeKey", "lastError", "createdAt", "sentAt"
      FROM "notify_deliveries" WHERE "id" = ${id}
    `;
    if (!row || row.status !== "queued") return;
    const attempts = (Number(row.attempts) || 0) + 1;
    await this.sql`UPDATE "notify_deliveries" SET "attempts" = ${attempts}, "updatedAt" = ${this.stamp()} WHERE "id" = ${id}`;
    const fail = async (reason: string): Promise<void> => {
      await this.sql`
        UPDATE "notify_deliveries" SET "status" = ${"failed"}, "lastError" = ${reason}, "payload" = ${null}, "updatedAt" = ${this.stamp()}
        WHERE "id" = ${id} AND "status" = ${"queued"}
      `;
      this.logger.warn({ deliveryId: id, target: row.targetName, reason }, "Deliver notification failed");
    };
    const [target] = row.targetId
      ? await this.sql<TargetRow[]>`
          SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt"
          FROM "notify_targets" WHERE "id" = ${row.targetId}
        `
      : [];
    if (!target) return fail("target removed");
    if (!bool(target.enabled)) return fail("target disabled");
    const channel = this.channels[target.channel];
    if (!channel) return fail("unknown channel");
    const payload = json<DeliveryPayload | null>(row.payload, null);
    if (!payload) return fail("message missing");
    let settings: TargetSettings;
    try {
      settings = await this.decryptedSettings(target);
    } catch (error) {
      return fail(reasonOf(error));
    }
    // Without a jobs module nothing reads the bot's updates, so a button that decides
    // in the chat would do nothing: such a target sends its web links only.
    if (settings.interactive && !this.hasJobs()) settings = { ...settings, interactive: "false" };
    const outgoing: Outgoing = {
      deliveryId: id,
      event: row.event,
      severity: isSeverity(row.severity) ? row.severity : "info",
      title: row.title,
      message: payload.message,
      links: payload.links,
      locale: payload.locale ?? null,
      ...(payload.truncated ? { truncated: true } : {}),
    };
    const { error, signal } = await withTimeout((abort) => channel.send(outgoing, settings, abort), this.timeoutMs);
    if (error === undefined) {
      // For as long as a send may take; after that the rest does not hold up other deliveries.
      await Promise.race([this.recordSent(id), pause(this.timeoutMs)]);
      return;
    }
    const reason = reasonOf(error, signal);
    if (options.final || attempts >= DELIVERY_ATTEMPTS || !isRetryable(error, signal)) return fail(reason);
    await this.sql`UPDATE "notify_deliveries" SET "lastError" = ${reason}, "updatedAt" = ${this.stamp()} WHERE "id" = ${id}`;
    throw new NotifyChannelError(reason, { retryable: true });
  }

  /**
   * Store that delivery `id` was sent, again until that works. Never throws: the
   * queue would take the delivery for failed, and its next attempt would send the
   * message once more. Until it is stored, `deliver` leaves the delivery alone.
   */
  private async recordSent(id: string): Promise<void> {
    const sentAt = this.stamp();
    this.unrecorded.add(id);
    for (let refusals = 0; ; refusals += 1) {
      try {
        await this.sql`
          UPDATE "notify_deliveries" SET "status" = ${"sent"}, "sentAt" = ${sentAt}, "payload" = ${null},
            "lastError" = ${null}, "updatedAt" = ${this.stamp()}
          WHERE "id" = ${id} AND "status" = ${"queued"}
        `;
        this.unrecorded.delete(id);
        return;
      } catch (error) {
        if (refusals === 0) {
          this.logger.warn({ deliveryId: id, reason: reasonOf(error) }, "Record sent notification failed; trying again");
        }
      }
      await pause(Math.min(RECORD_RETRY_MS * 2 ** refusals, MAX_RECORD_RETRY_MS));
    }
  }

  /** Send a fixed message to one target now, without recording a delivery. */
  async testTarget(id: string): Promise<{ ok: boolean; error?: string }> {
    const [target] = await this.sql<TargetRow[]>`
      SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt"
      FROM "notify_targets" WHERE "id" = ${id}
    `;
    if (!target) throw new AppException("TARGET_NOT_FOUND", "Notification target not found", 404);
    const channel = this.channels[target.channel];
    if (!channel) return { ok: false, error: "unknown channel" };
    let settings: TargetSettings;
    try {
      settings = await this.decryptedSettings(target);
    } catch (error) {
      return { ok: false, error: reasonOf(error) };
    }
    const locale = await this.locales.target({ channel: target.channel, settings: json<TargetSettings>(target.settings, {}) });
    const strings = notifyStrings(locale);
    const outgoing: Outgoing = {
      deliveryId: randomUUID(),
      event: "notifier.test",
      severity: "info",
      title: strings.testTitle,
      message: strings.testMessage(target.name),
      links: [{ label: strings.testLink, url: `${notifyLinkOrigin(this.env)}/admin/settings` }],
      locale,
    };
    const { error, signal } = await withTimeout((abort) => channel.send(outgoing, settings, abort), this.timeoutMs);
    return error === undefined ? { ok: true } : { ok: false, error: reasonOf(error, signal) };
  }

  /**
   * Queue again deliveries still waiting long after their last attempt (their
   * job was lost, e.g. with the queue's data), then remove deliveries and action
   * links older than the retention.
   */
  async sweep(days = DELIVERY_RETENTION_DAYS): Promise<void> {
    const stale = new Date(this.now() - STALE_DELIVERY_MS).toISOString();
    const stuck = await this.sql<{ id: string }[]>`
      SELECT "id" FROM "notify_deliveries" WHERE "status" = ${"queued"} AND "updatedAt" < ${stale}
      ORDER BY "createdAt" LIMIT 100
    `;
    for (const { id } of stuck) {
      await this.sql`UPDATE "notify_deliveries" SET "updatedAt" = ${this.stamp()} WHERE "id" = ${id}`;
      await this.dispatch(id);
    }
    const cutoff = new Date(this.now() - days * 86_400_000).toISOString();
    await this.sql`DELETE FROM "notify_deliveries" WHERE "createdAt" < ${cutoff}`;
    await this.sql`DELETE FROM "notify_actions" WHERE "expiresAt" < ${cutoff}`;
    await this.sql`DELETE FROM "notify_telegram_codes" WHERE "expiresAt" < ${this.stamp()}`;
  }

  // ── Targets ───────────────────────────────────────────────────────────────

  async listTargets(): Promise<TargetView[]> {
    const rows = await this.sql<TargetRow[]>`
      SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt"
      FROM "notify_targets" ORDER BY "name"
    `;
    const views = rows.map(targetView);
    const interactive = rows.filter((row) => row.channel === "telegram" && telegramInteractive(json<TargetSettings>(row.settings, {})));
    if (interactive.length === 0) return views;
    const states = await this.sql<BotStateRow[]>`
      SELECT "botId", "username", "lastPolledAt", "lastError" FROM "notify_telegram_bots"
    `;
    for (const row of interactive) {
      const token = (await this.decryptedSettings(row).catch(() => ({} as TargetSettings))).botToken ?? "";
      const botId = telegramBotId(token);
      const state = states.find((entry) => entry.botId === botId);
      const view = views.find((entry) => entry.id === row.id);
      if (!view) continue;
      view.interactive = {
        available: this.hasJobs(),
        botUsername: state?.username ?? null,
        lastPolledAt: iso(state?.lastPolledAt),
        lastError: botId ? state?.lastError ?? null : "the bot token is not valid",
      };
    }
    return views;
  }

  private async targetRow(id: string): Promise<TargetRow> {
    const [row] = await this.sql<TargetRow[]>`
      SELECT "id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt"
      FROM "notify_targets" WHERE "id" = ${id}
    `;
    if (!row) throw new AppException("TARGET_NOT_FOUND", "Notification target not found", 404);
    return row;
  }

  /** Merge `input` into stored settings; pure apart from encryption. */
  private mergeSettings(
    channel: TargetChannel,
    input: Record<string, string | null> | undefined,
    currentPlain: TargetSettings,
    currentSecrets: Record<string, string>,
  ): { settings: TargetSettings; secrets: Record<string, string> } {
    const settings: TargetSettings = {};
    const secrets: Record<string, string> = {};
    const known = new Set([...channel.fields.map((field) => field.key), "locale"]);
    for (const key of Object.keys(input ?? {})) if (!known.has(key)) invalid(`unknown setting ${key}`);
    // Every channel has a `locale`: a language tag, or empty for automatic.
    const locale = (input?.locale === undefined ? currentPlain.locale ?? "" : input.locale ?? "").trim();
    if (locale) {
      if (!isLocaleTag(locale)) invalid("locale must be a language tag such as \"ko\", or empty for automatic");
      try {
        settings.locale = Intl.getCanonicalLocales(locale)[0] ?? locale;
      } catch {
        invalid("locale must be a language tag such as \"ko\", or empty for automatic");
      }
    }
    for (const field of channel.fields) {
      const given = input?.[field.key];
      const value = typeof given === "string" ? given.trim() : given;
      if (field.kind === "secret") {
        if (value === null) {
          /* removed */
        } else if (value) {
          if (value.length > field.maxLength) invalid(`${field.key} is too long`);
          secrets[field.key] = encryptSecret(value);
        } else if (currentSecrets[field.key]) {
          secrets[field.key] = currentSecrets[field.key] as string;
        }
        if (field.required && !secrets[field.key]) invalid(`${field.key} is required`);
        continue;
      }
      if (field.kind === "switch") {
        if (value !== undefined && value !== null && !["", "true", "false"].includes(value)) {
          invalid(`${field.key} must be true or false`);
        }
        if (value === undefined ? currentPlain[field.key] === "true" : value === "true") settings[field.key] = "true";
        continue;
      }
      const next = value === undefined ? currentPlain[field.key] ?? "" : value ?? "";
      if (next.length > field.maxLength) invalid(`${field.key} is too long`);
      if (field.required && !next) invalid(`${field.key} is required`);
      if (next && field.kind === "url" && !isHttpUrl(next)) invalid(`${field.key} must be an http(s) URL`);
      if (next && field.kind === "list") {
        const entries = next.split(",").map((entry) => entry.trim()).filter(Boolean);
        if (entries.length > 20 || entries.some((entry) => !EMAIL.test(entry))) invalid(`${field.key} must list up to 20 email addresses`);
        settings[field.key] = entries.join(", ");
        continue;
      }
      if (next) settings[field.key] = next;
    }
    return { settings, secrets };
  }

  private validName(name: unknown): string {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 80) invalid("name must be 1 to 80 characters");
    return name.trim();
  }

  async createTarget(input: TargetInput, actorId: string | null): Promise<TargetView> {
    const name = this.validName(input.name);
    if (!isTargetChannelType(input.channel)) invalid("unknown channel");
    const [{ count } = { count: 0 }] = await this.sql<{ count: number | string }[]>`SELECT COUNT(*) AS "count" FROM "notify_targets"`;
    if (Number(count) >= MAX_TARGETS) invalid(`at most ${MAX_TARGETS} targets`);
    const { settings, secrets } = this.mergeSettings(TARGET_CHANNELS[input.channel], input.settings, {}, {});
    const id = randomUUID();
    const at = this.stamp();
    try {
      await this.sql`
        INSERT INTO "notify_targets" ("id", "name", "channel", "enabled", "settings", "secrets", "createdAt", "updatedAt")
        VALUES (${id}, ${name}, ${input.channel}, ${input.enabled ?? true}, ${JSON.stringify(settings)},
          ${JSON.stringify(secrets)}, ${at}, ${at})
      `;
    } catch (error) {
      if (await this.nameTaken(name)) throw new AppException("TARGET_NAME_TAKEN", "A target with this name exists", 409);
      throw error;
    }
    this.audit({ action: "notifier.target.create", actorId, targetType: "notification-target", targetId: id, targetLabel: name, metadata: { channel: input.channel } });
    this.targetsChanged();
    return targetView(await this.targetRow(id));
  }

  private async nameTaken(name: string, except?: string): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`SELECT "id" FROM "notify_targets" WHERE "name" = ${name}`;
    return rows.some((row) => row.id !== except);
  }

  async updateTarget(id: string, input: TargetInput, actorId: string | null): Promise<TargetView> {
    const row = await this.targetRow(id);
    if (input.channel !== undefined && input.channel !== row.channel) invalid("the channel of a target cannot change");
    const channelType = isTargetChannelType(row.channel) ? row.channel : invalid("unknown channel");
    const name = input.name === undefined ? row.name : this.validName(input.name);
    if (name !== row.name && await this.nameTaken(name, id)) throw new AppException("TARGET_NAME_TAKEN", "A target with this name exists", 409);
    const { settings, secrets } = this.mergeSettings(
      TARGET_CHANNELS[channelType],
      input.settings,
      json<TargetSettings>(row.settings, {}),
      json<Record<string, string>>(row.secrets, {}),
    );
    const enabled = input.enabled ?? bool(row.enabled);
    await this.sql`
      UPDATE "notify_targets" SET "name" = ${name}, "enabled" = ${enabled}, "settings" = ${JSON.stringify(settings)},
        "secrets" = ${JSON.stringify(secrets)}, "updatedAt" = ${this.stamp()}
      WHERE "id" = ${id}
    `;
    this.audit({
      action: "notifier.target.update",
      actorId,
      targetType: "notification-target",
      targetId: id,
      targetLabel: name,
      // Which settings changed, never their values.
      metadata: { fields: Object.keys(input.settings ?? {}), ...(input.enabled === undefined ? {} : { enabled }) },
    });
    this.targetsChanged();
    return targetView(await this.targetRow(id));
  }

  async deleteTarget(id: string, actorId: string | null): Promise<void> {
    const row = await this.targetRow(id);
    await this.sql.begin(async (tx) => {
      await tx`DELETE FROM "notify_rules" WHERE "targetId" = ${id}`;
      await tx`DELETE FROM "notify_targets" WHERE "id" = ${id}`;
    });
    this.audit({ action: "notifier.target.delete", actorId, targetType: "notification-target", targetId: id, targetLabel: row.name });
    this.targetsChanged();
  }

  // ── Rules ─────────────────────────────────────────────────────────────────

  async listRules(): Promise<RuleView[]> {
    const rows = await this.sql<RuleRow[]>`
      SELECT "id", "event", "targetId", "minSeverity", "throttleSeconds", "enabled", "createdAt", "updatedAt"
      FROM "notify_rules" ORDER BY "event", "createdAt"
    `;
    return rows.map(ruleView);
  }

  private async validRule(input: RuleInput, current?: RuleView): Promise<Omit<RuleView, "id" | "createdAt" | "updatedAt">> {
    const event = (input.event ?? current?.event ?? "").trim();
    if (!RULE_PATTERN.test(event)) invalid("event must be an event name, a pattern with *, or *");
    const targetId = input.targetId ?? current?.targetId ?? "";
    await this.targetRow(targetId).catch(() => invalid("targetId does not name a target"));
    const minSeverity = input.minSeverity ?? current?.minSeverity ?? "info";
    if (!isSeverity(minSeverity)) invalid("minSeverity must be info, warning or critical");
    const throttleSeconds = input.throttleSeconds ?? current?.throttleSeconds ?? 0;
    if (!Number.isSafeInteger(throttleSeconds) || throttleSeconds < 0 || throttleSeconds > 86_400) {
      invalid("throttleSeconds must be a whole number from 0 to 86400");
    }
    return { event, targetId, minSeverity, throttleSeconds, enabled: input.enabled ?? current?.enabled ?? true };
  }

  async createRule(input: RuleInput, actorId: string | null): Promise<RuleView> {
    const [{ count } = { count: 0 }] = await this.sql<{ count: number | string }[]>`SELECT COUNT(*) AS "count" FROM "notify_rules"`;
    if (Number(count) >= MAX_RULES) invalid(`at most ${MAX_RULES} rules`);
    const rule = await this.validRule(input);
    const id = randomUUID();
    const at = this.stamp();
    await this.sql`
      INSERT INTO "notify_rules" ("id", "event", "targetId", "minSeverity", "throttleSeconds", "enabled", "createdAt", "updatedAt")
      VALUES (${id}, ${rule.event}, ${rule.targetId}, ${rule.minSeverity}, ${rule.throttleSeconds}, ${rule.enabled}, ${at}, ${at})
    `;
    this.audit({ action: "notifier.rule.create", actorId, targetType: "notification-rule", targetId: id, targetLabel: rule.event });
    return this.rule(id);
  }

  private async rule(id: string): Promise<RuleView> {
    const [row] = await this.sql<RuleRow[]>`
      SELECT "id", "event", "targetId", "minSeverity", "throttleSeconds", "enabled", "createdAt", "updatedAt"
      FROM "notify_rules" WHERE "id" = ${id}
    `;
    if (!row) throw new AppException("RULE_NOT_FOUND", "Notification rule not found", 404);
    return ruleView(row);
  }

  async updateRule(id: string, input: RuleInput, actorId: string | null): Promise<RuleView> {
    const rule = await this.validRule(input, await this.rule(id));
    await this.sql`
      UPDATE "notify_rules" SET "event" = ${rule.event}, "targetId" = ${rule.targetId}, "minSeverity" = ${rule.minSeverity},
        "throttleSeconds" = ${rule.throttleSeconds}, "enabled" = ${rule.enabled}, "updatedAt" = ${this.stamp()}
      WHERE "id" = ${id}
    `;
    this.audit({ action: "notifier.rule.update", actorId, targetType: "notification-rule", targetId: id, targetLabel: rule.event });
    return this.rule(id);
  }

  async deleteRule(id: string, actorId: string | null): Promise<void> {
    const rule = await this.rule(id);
    await this.sql`DELETE FROM "notify_rules" WHERE "id" = ${id}`;
    this.audit({ action: "notifier.rule.delete", actorId, targetType: "notification-rule", targetId: id, targetLabel: rule.event });
  }

  // ── Deliveries ────────────────────────────────────────────────────────────

  async listDeliveries(query: { status?: string; limit?: number; before?: string } = {}): Promise<DeliveryView[]> {
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const status = query.status === "queued" || query.status === "sent" || query.status === "failed" ? query.status : null;
    const before = query.before && !Number.isNaN(Date.parse(query.before)) ? new Date(query.before).toISOString() : null;
    const sql = this.sql;
    const rows = await sql<DeliveryRow[]>`
      SELECT "id", "event", "severity", "targetId", "targetName", "channel", "status", "attempts", "title", "payload",
             "dedupeKey", "lastError", "createdAt", "sentAt"
      FROM "notify_deliveries"
      WHERE 1 = 1
        ${status ? sql`AND "status" = ${status}` : sql``}
        ${before ? sql`AND "createdAt" < ${before}` : sql``}
      ORDER BY "createdAt" DESC, "id" DESC
      LIMIT ${limit}
    `;
    return rows.map(deliveryView);
  }
}

// ── Module-level entry point ────────────────────────────────────────────────

let current: NotifyService | null = null;

/** The notifier module installs its service here; tests may too. */
export function setNotifyService(service: NotifyService | null): void {
  current = service;
}

/**
 * Send a notification through the rules (or to `request.targets`). Call it from
 * the API process; from the BullMQ worker process, add a job to the `NOTIFY_JOB`
 * queue with the same request instead. Throws only for an invalid request.
 */
export async function notify(request: NotifyRequest): Promise<NotifyOutcome> {
  if (!current) throw new Error("The notifier module is not configured in this process");
  return current.notify(request);
}

/**
 * Register what a notification action does (see NotifyActionHandler); null removes
 * it. Call it from apps/api/src/app.extensions.ts; `notify()` refuses an action
 * whose handler is not registered.
 */
export function setNotifyActionHandler(name: string, handler: NotifyActionHandler | null): void {
  registerHandler(actionHandlers, name, handler);
}
