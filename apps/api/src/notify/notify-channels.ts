import { createHmac } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { sendMail } from "../mail/mailer";
import { NotifyChannelError } from "./notifier";
import { notifyStrings } from "./notify-locale";

// The channels a notification target can use. A target is one destination (a
// Telegram chat, a Slack channel's webhook, a topic on an ntfy server) with its
// own settings; rules decide which events reach which targets. Every channel
// gets the same rendered message and turns it into its service's format.

export const SEVERITIES = ["info", "warning", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export function isSeverity(value: unknown): value is Severity {
  return typeof value === "string" && (SEVERITIES as readonly string[]).includes(value);
}

export function severityRank(severity: Severity): number {
  return SEVERITIES.indexOf(severity);
}

/**
 * A link a person opens: the notification's own `url` or one of its actions. An
 * action also has `callback`, the data a Telegram button that decides in the chat
 * carries; other channels use the link.
 */
export type OutgoingLink = { label: string; url: string; style?: "primary" | "danger"; callback?: string };

/** What every channel receives for one delivery. */
export type Outgoing = {
  deliveryId: string;
  event: string;
  severity: Severity;
  title: string;
  message: string;
  links: OutgoingLink[];
  /**
   * The language the delivery is written in (see NotifyLocales); a channel's own
   * words, such as Telegram's "on the web" buttons, use it. Null or absent: English.
   */
  locale?: string | null;
};

/** `switch` is on when its value is "true". */
export type ChannelFieldKind = "text" | "secret" | "url" | "list" | "switch";

export type ChannelField = {
  key: string;
  kind: ChannelFieldKind;
  required: boolean;
  maxLength: number;
};

export type TargetSettings = Record<string, string>;

export interface TargetChannel {
  /** Settings the target stores; `secret` ones are encrypted and never read back. */
  fields: readonly ChannelField[];
  /** Deliver one message. Honour `signal`: the attempt is abandoned when it fires. */
  send(outgoing: Outgoing, settings: TargetSettings, signal: AbortSignal): Promise<void>;
}

const MAX_LINKS = 5;

function truncate(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : `${chars.slice(0, limit - 1).join("")}…`;
}

/** A reason a service gave, shortened; it is shown to administrators and logged. */
async function failOnHttpError(response: Response, detailOf?: (body: unknown) => string | undefined): Promise<void> {
  if (response.ok) return;
  let detail: string | undefined;
  if (detailOf) {
    try {
      detail = detailOf(await response.json());
    } catch {
      /* no JSON body */
    }
  }
  const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
  throw new NotifyChannelError(truncate(`HTTP ${response.status}${detail ? `: ${detail}` : ""}`, 200), { retryable });
}

// ── Private addresses ───────────────────────────────────────────────────────
// A target's URL is typed by an administrator, so this is not a boundary against
// them: it stops a mistyped or pasted URL from making the server call something
// on its own network (a metadata endpoint, an admin port). Hosts listed in
// NOTIFY_PRIVATE_HOSTS (comma-separated, e.g. a self-hosted ntfy) are allowed.

function ipv4Private(address: string): boolean {
  const parts = address.split(".").map(Number);
  const [a = 0, b = 0] = parts;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    a >= 224;
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return ipv4Private(address);
  if (family !== 6) return true;
  const lower = address.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped?.[1]) return ipv4Private(mapped[1]);
  return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || /^ff/.test(lower);
}

export type AddressLookup = (hostname: string) => Promise<string[]>;

const systemLookup: AddressLookup = async (hostname) =>
  (await lookup(hostname, { all: true })).map((entry) => entry.address);

/** Throws unless `value` is an http(s) URL whose host resolves only to public addresses or is allowed. */
export async function assertDeliverableUrl(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  resolve: AddressLookup = systemLookup,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NotifyChannelError("invalid URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new NotifyChannelError("invalid URL");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allowed = (env.NOTIFY_PRIVATE_HOSTS ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (allowed.includes(host)) return url;
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch {
    throw new NotifyChannelError("host not found", { retryable: true });
  }
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    throw new NotifyChannelError("private address not allowed; add the host to NOTIFY_PRIVATE_HOSTS");
  }
  return url;
}

function plainText(outgoing: Outgoing): string {
  const links = outgoing.links.map((link) => `${link.label}: ${link.url}`);
  return [outgoing.title, outgoing.message, ...(links.length ? [links.join("\n")] : [])].join("\n\n");
}

async function postJson(url: string, body: unknown, signal: AbortSignal, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
}

// ── Telegram ────────────────────────────────────────────────────────────────

export const DEFAULT_TELEGRAM_API_URL = "https://api.telegram.org";

type TelegramButton = { text: string; url: string } | { text: string; callback_data: string };

/** Whether a Telegram target answers its action buttons in the chat. */
export function telegramInteractive(settings: TargetSettings): boolean {
  return settings.interactive === "true";
}

/**
 * An interactive target gives each action a row of two buttons: one that decides in
 * the chat (callback data) and the action's signed web link, so a person who has not
 * linked Telegram, or anyone while nothing reads the bot's updates, can still decide
 * on the web. With `urlButtons` false every link goes into the text instead and only
 * the buttons that decide in the chat stay.
 */
function telegramBody(outgoing: Outgoing, settings: TargetSettings, urlButtons: boolean): Record<string, unknown> {
  const links = outgoing.links.slice(0, MAX_LINKS);
  const interactive = telegramInteractive(settings);
  const text = !urlButtons && links.length ? plainText({ ...outgoing, links }) : `${outgoing.title}\n\n${outgoing.message}`;
  const topic = Number.parseInt(settings.topicId ?? "", 10);
  const buttons = links.flatMap((link): TelegramButton[][] => {
    if (!interactive || !link.callback) return urlButtons ? [[{ text: truncate(link.label, 60), url: link.url }]] : [];
    const chat: TelegramButton = { text: truncate(link.label, 60), callback_data: link.callback };
    const web = notifyStrings(outgoing.locale).onTheWeb(truncate(link.label, 48));
    return [urlButtons ? [chat, { text: web, url: link.url }] : [chat]];
  });
  return {
    chat_id: settings.chatId,
    ...(Number.isSafeInteger(topic) && topic > 0 ? { message_thread_id: topic } : {}),
    text: truncate(text, 4096),
    link_preview_options: { is_disabled: true },
    ...(buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
  };
}

export const telegramChannel: TargetChannel = {
  fields: [
    { key: "botToken", kind: "secret", required: true, maxLength: 128 },
    { key: "chatId", kind: "text", required: true, maxLength: 64 },
    { key: "topicId", kind: "text", required: false, maxLength: 16 },
    // Actions decide in the chat; the notifier reads this bot's updates for that.
    { key: "interactive", kind: "switch", required: false, maxLength: 5 },
  ],
  send: async (outgoing, settings, signal) => {
    const base = (process.env.TELEGRAM_API_URL || DEFAULT_TELEGRAM_API_URL).replace(/\/+$/, "");
    const endpoint = `${base}/bot${settings.botToken}/sendMessage`;
    const description = (body: unknown): string | undefined =>
      typeof (body as { description?: unknown })?.description === "string"
        ? (body as { description: string }).description
        : undefined;
    let response = await postJson(endpoint, telegramBody(outgoing, settings, true), signal);
    if (response.status === 400 && outgoing.links.length > 0) {
      // Telegram refuses buttons whose URL it considers unreachable (a localhost
      // link in development). The message still matters, so the links go into the text.
      let reason: string | undefined;
      try {
        reason = description(await response.clone().json());
      } catch {
        reason = undefined;
      }
      if (reason && /button|url/i.test(reason)) {
        response = await postJson(endpoint, telegramBody(outgoing, settings, false), signal);
      }
    }
    await failOnHttpError(response, description);
  },
};

// ── Slack (incoming webhook) ────────────────────────────────────────────────

function slackEscape(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export const slackChannel: TargetChannel = {
  fields: [{ key: "webhookUrl", kind: "secret", required: true, maxLength: 512 }],
  send: async (outgoing, settings, signal) => {
    const url = await assertDeliverableUrl(settings.webhookUrl ?? "");
    const links = outgoing.links.slice(0, MAX_LINKS).map((link) => `<${link.url}|${slackEscape(link.label)}>`);
    const text = [`*${slackEscape(outgoing.title)}*`, slackEscape(outgoing.message), ...(links.length ? [links.join("  ·  ")] : [])]
      .join("\n");
    await failOnHttpError(await postJson(url.href, { text: truncate(text, 3000), unfurl_links: false }, signal));
  },
};

// ── Discord (webhook) ───────────────────────────────────────────────────────

const DISCORD_COLORS: Record<Severity, number> = { info: 0x3b82f6, warning: 0xf59e0b, critical: 0xef4444 };

export const discordChannel: TargetChannel = {
  fields: [{ key: "webhookUrl", kind: "secret", required: true, maxLength: 512 }],
  send: async (outgoing, settings, signal) => {
    const url = await assertDeliverableUrl(settings.webhookUrl ?? "");
    const links = outgoing.links.slice(0, MAX_LINKS).map((link) => `[${link.label.replaceAll("]", ")")}](${link.url})`);
    const description = [outgoing.message, ...(links.length ? [links.join("  ·  ")] : [])].join("\n\n");
    await failOnHttpError(await postJson(url.href, {
      embeds: [{
        title: truncate(outgoing.title, 256),
        description: truncate(description, 4096),
        color: DISCORD_COLORS[outgoing.severity],
      }],
      // Never ping anyone because a message happens to contain @everyone.
      allowed_mentions: { parse: [] },
    }, signal));
  },
};

// ── Microsoft Teams (Workflows webhook) ─────────────────────────────────────
// Teams' Workflows webhooks take Adaptive Cards only, not the retired
// connector MessageCard format. Version 1.2 is the one every client renders.

export const teamsChannel: TargetChannel = {
  fields: [{ key: "webhookUrl", kind: "secret", required: true, maxLength: 1024 }],
  send: async (outgoing, settings, signal) => {
    const url = await assertDeliverableUrl(settings.webhookUrl ?? "");
    await failOnHttpError(await postJson(url.href, {
      type: "message",
      attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [
            { type: "TextBlock", text: truncate(outgoing.title, 250), weight: "Bolder", size: "Medium", wrap: true },
            { type: "TextBlock", text: truncate(outgoing.message, 2000), wrap: true },
          ],
          actions: outgoing.links.slice(0, MAX_LINKS).map((link) => ({
            type: "Action.OpenUrl",
            title: truncate(link.label, 60),
            url: link.url,
          })),
        },
      }],
    }, signal));
  },
};

// ── ntfy ────────────────────────────────────────────────────────────────────

export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
const NTFY_PRIORITY: Record<Severity, number> = { info: 3, warning: 4, critical: 5 };

export const ntfyChannel: TargetChannel = {
  fields: [
    { key: "server", kind: "url", required: false, maxLength: 512 },
    { key: "topic", kind: "text", required: true, maxLength: 64 },
    { key: "token", kind: "secret", required: false, maxLength: 256 },
  ],
  send: async (outgoing, settings, signal) => {
    const server = await assertDeliverableUrl(settings.server || DEFAULT_NTFY_SERVER);
    const [first, ...rest] = outgoing.links;
    // ntfy shows at most three action buttons; the first link is also the click target.
    await failOnHttpError(await postJson(server.href, {
      topic: settings.topic,
      title: truncate(outgoing.title, 250),
      message: truncate(outgoing.message, 4000),
      priority: NTFY_PRIORITY[outgoing.severity],
      ...(first ? { click: first.url } : {}),
      actions: [first, ...rest].filter((link): link is OutgoingLink => Boolean(link)).slice(0, 3)
        .map((link) => ({ action: "view", label: truncate(link.label, 40), url: link.url, clear: true })),
    }, signal, settings.token ? { authorization: `Bearer ${settings.token}` } : {}),
    (body) => typeof (body as { error?: unknown })?.error === "string" ? (body as { error: string }).error : undefined);
  },
};

// ── Generic webhook (signed) ────────────────────────────────────────────────

/** `sha256=<hex>` over `<timestamp>.<body>`: what a receiver recomputes to trust a delivery. */
export function webhookSignature(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

export const webhookTargetChannel: TargetChannel = {
  fields: [
    { key: "url", kind: "secret", required: true, maxLength: 2048 },
    { key: "signingSecret", kind: "secret", required: false, maxLength: 256 },
  ],
  send: async (outgoing, settings, signal) => {
    const url = await assertDeliverableUrl(settings.url ?? "");
    const body = JSON.stringify({
      deliveryId: outgoing.deliveryId,
      event: outgoing.event,
      severity: outgoing.severity,
      title: outgoing.title,
      message: outgoing.message,
      // A Telegram button's callback data stays inside the app.
      links: outgoing.links.map((link) => ({ label: link.label, url: link.url, ...(link.style ? { style: link.style } : {}) })),
      sentAt: new Date().toISOString(),
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-podokit-event": outgoing.event,
      "x-podokit-delivery": outgoing.deliveryId,
    };
    if (settings.signingSecret) {
      headers["x-podokit-timestamp"] = timestamp;
      headers["x-podokit-signature"] = webhookSignature(settings.signingSecret, timestamp, body);
    }
    await failOnHttpError(await fetch(url.href, { method: "POST", headers, body, signal, redirect: "error" }));
  },
};

// ── Pushover and email, as targets ──────────────────────────────────────────

export const DEFAULT_PUSHOVER_API_URL = "https://api.pushover.net/1/messages.json";
const PUSHOVER_PRIORITY: Record<Severity, number> = { info: 0, warning: 0, critical: 1 };

export const pushoverTargetChannel: TargetChannel = {
  fields: [
    { key: "token", kind: "secret", required: true, maxLength: 64 },
    { key: "userKey", kind: "secret", required: true, maxLength: 64 },
  ],
  send: async (outgoing, settings, signal) => {
    const [first, ...rest] = outgoing.links;
    const extra = rest.map((link) => `${link.label}: ${link.url}`).join("\n");
    const form = new URLSearchParams({
      token: settings.token ?? "",
      user: settings.userKey ?? "",
      title: truncate(outgoing.title, 250),
      message: truncate([outgoing.message, extra].filter(Boolean).join("\n\n"), 1024),
      priority: String(PUSHOVER_PRIORITY[outgoing.severity]),
    });
    if (first && first.url.length <= 512) {
      form.set("url", first.url);
      form.set("url_title", truncate(first.label, 100));
    }
    const response = await fetch(process.env.PUSHOVER_API_URL || DEFAULT_PUSHOVER_API_URL, { method: "POST", body: form, signal });
    await failOnHttpError(response, (body) => {
      const errors = (body as { errors?: unknown })?.errors;
      return Array.isArray(errors) ? errors.filter((entry): entry is string => typeof entry === "string").join("; ") : undefined;
    });
  },
};

export const emailTargetChannel: TargetChannel = {
  fields: [{ key: "recipients", kind: "list", required: true, maxLength: 2000 }],
  send: async (outgoing, settings, signal) => {
    const recipients = (settings.recipients ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
    if (recipients.length === 0) throw new NotifyChannelError("no recipients");
    const links = outgoing.links.map((link) => `${link.label}: ${link.url}`).join("\n");
    await sendMail(
      { to: recipients.join(", "), subject: truncate(outgoing.title, 250), text: [outgoing.message, links].filter(Boolean).join("\n\n") },
      { signal },
    );
  },
};

export const TARGET_CHANNELS = {
  telegram: telegramChannel,
  slack: slackChannel,
  discord: discordChannel,
  teams: teamsChannel,
  ntfy: ntfyChannel,
  webhook: webhookTargetChannel,
  pushover: pushoverTargetChannel,
  email: emailTargetChannel,
} as const satisfies Record<string, TargetChannel>;

export type TargetChannelType = keyof typeof TARGET_CHANNELS;

export function isTargetChannelType(value: unknown): value is TargetChannelType {
  return typeof value === "string" && Object.hasOwn(TARGET_CHANNELS, value);
}
