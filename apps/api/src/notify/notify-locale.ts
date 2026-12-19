import type { SQL } from "bun";

// Which language a notification is written in for each target, and the
// notifier's own words (button suffixes, the test message, Telegram answers) in
// that language. The app supplies its text per locale in `localized`; this file
// supplies only the notifier's fixed strings.

const LOCALE_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
export const LOCALE_MAX_LENGTH = 35;

/** Whether `value` has the shape of a BCP 47 language tag. */
export function isLocaleTag(value: unknown): value is string {
  return typeof value === "string" && value.length <= LOCALE_MAX_LENGTH && LOCALE_TAG.test(value);
}

/**
 * The entry of `entries` for `locale`: the same tag (ignoring case), then the
 * same language ("ko" for "ko-KR", "pt-BR" for "pt"). Undefined when there is none.
 */
export function pickLocale<T>(entries: Record<string, T> | null | undefined, locale: string | null | undefined): T | undefined {
  if (!entries || !locale) return undefined;
  const keys = Object.keys(entries);
  const wanted = locale.toLowerCase();
  const exact = keys.find((key) => key.toLowerCase() === wanted);
  if (exact) return entries[exact];
  const language = wanted.split("-")[0];
  const sameLanguage = keys.find((key) => key.toLowerCase() === language) ??
    keys.find((key) => key.toLowerCase().split("-")[0] === language);
  return sameLanguage ? entries[sameLanguage] : undefined;
}

// ── The notifier's own strings ──────────────────────────────────────────────

export type NotifyStrings = {
  untitled: string;
  open: string;
  /** A Telegram button that opens an action's web page next to the one that decides in the chat. */
  onTheWeb: (label: string) => string;
  /** The sentence that ends a message cut short; with a link, it says the rest is behind it. */
  cutShort: (hasLink: boolean) => string;
  testTitle: string;
  testMessage: (target: string) => string;
  testLink: string;
  decided: (label: string, by: string | null) => string;
  expiredLine: string;
  alreadyAnswered: (line: string) => string;
  done: string;
  notHandled: string;
  linkFirst: string;
  accountBlocked: string;
  beingAnswered: string;
  expired: string;
  refused: Record<string, string>;
  cannotTake: string;
  codeExposed: string;
  startHelp: string;
  linked: (name: string) => string;
  codeInvalid: string;
};

const en: NotifyStrings = {
  untitled: "Notification",
  open: "Open",
  onTheWeb: (label) => `${label} on the web`,
  cutShort: (hasLink) => (hasLink ? "Cut short here. The rest is behind the link." : "Cut short here."),
  testTitle: "Test notification",
  testMessage: (target) => `Notifications to "${target}" are working. This is a test sent from the admin Settings page.`,
  testLink: "Open settings",
  decided: (label, by) => `Decided: ${label}${by ? ` by ${by}` : ""}`,
  expiredLine: "Expired",
  alreadyAnswered: (line) => `Already answered. ${line}`,
  done: "Done",
  notHandled: "This button is not handled here.",
  linkFirst: "Link your Telegram account in your notification settings to answer here.",
  accountBlocked: "Your account may not answer notifications.",
  beingAnswered: "This notification is being answered.",
  expired: "This notification has expired.",
  refused: {
    ACTION_NOT_FOUND: "This button is no longer valid.",
    ACTION_FORBIDDEN: "You may not take this action.",
    ACTION_UNAVAILABLE: "This action is not available on this server.",
    ACTION_FAILED: "The action failed; try again.",
  },
  cannotTake: "This action could not be taken.",
  codeExposed: "That code was sent where others can see it, so it no longer works. Create a new one and send it to me in a private chat.",
  startHelp: "To answer notification buttons here, create a link code in your notification settings and send /start <code>.",
  linked: (name) => `This Telegram account is linked to ${name}. Buttons you press in notifications now act as that account.`,
  codeInvalid: "This code is not valid or has expired. Create a new one in your notification settings.",
};

const ko: NotifyStrings = {
  untitled: "알림",
  open: "열기",
  onTheWeb: (label) => `웹에서 ${label}`,
  cutShort: (hasLink) => (hasLink ? "여기서 잘렸습니다. 나머지는 아래 링크에서 볼 수 있습니다." : "여기서 잘렸습니다."),
  testTitle: "테스트 알림",
  testMessage: (target) => `"${target}"(으)로 알림이 정상적으로 전송됩니다. 관리자 설정 페이지에서 보낸 테스트입니다.`,
  testLink: "설정 열기",
  decided: (label, by) => `결정됨: ${label}${by ? ` (${by})` : ""}`,
  expiredLine: "만료됨",
  alreadyAnswered: (line) => `이미 응답했습니다. ${line}`,
  done: "완료",
  notHandled: "이 버튼은 여기서 처리하지 않습니다.",
  linkFirst: "여기서 응답하려면 알림 설정에서 텔레그램 계정을 연결하세요.",
  accountBlocked: "이 계정은 알림에 응답할 수 없습니다.",
  beingAnswered: "이 알림은 응답을 처리하는 중입니다.",
  expired: "이 알림은 만료되었습니다.",
  refused: {
    ACTION_NOT_FOUND: "이 버튼은 더 이상 유효하지 않습니다.",
    ACTION_FORBIDDEN: "이 작업을 할 권한이 없습니다.",
    ACTION_UNAVAILABLE: "이 서버에서는 이 작업을 사용할 수 없습니다.",
    ACTION_FAILED: "작업에 실패했습니다. 다시 시도하세요.",
  },
  cannotTake: "이 작업을 수행할 수 없습니다.",
  codeExposed: "이 코드는 다른 사람이 볼 수 있는 곳에 보내져 더 이상 쓸 수 없습니다. 새 코드를 만들어 개인 대화로 보내 주세요.",
  startHelp: "여기서 알림 버튼에 응답하려면 알림 설정에서 연결 코드를 만들고 /start <코드>를 보내세요.",
  linked: (name) => `이 텔레그램 계정이 ${name} 계정에 연결되었습니다. 이제 알림의 버튼을 누르면 그 계정으로 처리됩니다.`,
  codeInvalid: "코드가 올바르지 않거나 만료되었습니다. 알림 설정에서 새 코드를 만드세요.",
};

const STRINGS: Record<string, NotifyStrings> = { en, ko };

/** The notifier's strings in `locale`'s language; English when it has none. */
export function notifyStrings(locale: string | null | undefined): NotifyStrings {
  return pickLocale(STRINGS, locale) ?? en;
}

// ── Resolving a target's language ───────────────────────────────────────────

/** A Telegram chat with a person (not a group or channel) has a positive id. */
export function isPrivateTelegramChat(chatId: string | number | null | undefined): boolean {
  return /^[1-9]\d{0,19}$/.test(String(chatId ?? "").trim());
}

export type LocaleTarget = { channel: string; settings: Record<string, string> };

/**
 * Looks up the languages a target's messages use. A target's `locale` setting
 * names one; empty means automatic:
 *  - a private Telegram chat linked to an app account: that account's preferred language;
 *  - an email target addressed to exactly one app account: that account's preferred language;
 *  - otherwise the site language (the admin `locale` setting), then none (the
 *    request's own `title`/`message` and English fixed strings).
 * Every lookup tolerates a missing table or column (the auth or admin-dashboard
 * module not installed, migrations not run yet) by answering null.
 */
export class NotifyLocales {
  constructor(private readonly sql: SQL) {}

  private async quietly<T>(run: () => Promise<T>): Promise<T | null> {
    try {
      return await run();
    } catch {
      return null;
    }
  }

  /** The admin-configured site language, or null. */
  async site(): Promise<string | null> {
    const rows = await this.quietly(() => this.sql<{ value: string | null }[]>`
      SELECT "value" FROM "app_setting" WHERE "key" = ${"site.locale"}
    `);
    const value = rows?.[0]?.value;
    return isLocaleTag(value) ? value : null;
  }

  private preference(row: Record<string, unknown> | undefined): string | null {
    return isLocaleTag(row?.locale) ? row.locale : null;
  }

  /** The preferred language of app account `userId`, or null. */
  async user(userId: string): Promise<string | null> {
    // SELECT *: the column exists once the auth schema has been migrated.
    const rows = await this.quietly(() => this.sql<Record<string, unknown>[]>`SELECT * FROM "user" WHERE "id" = ${userId}`);
    return this.preference(rows?.[0]);
  }

  private async userByEmail(address: string): Promise<string | null> {
    const rows = await this.quietly(() => this.sql<Record<string, unknown>[]>`
      SELECT * FROM "user" WHERE "email" = ${address.trim().toLowerCase()}
    `);
    return rows?.length === 1 ? this.preference(rows[0]) : null;
  }

  /** The preferred language of the account a Telegram user linked, or null. */
  async telegramUser(telegramUserId: string | number): Promise<string | null> {
    const rows = await this.quietly(() => this.sql<{ userId: string }[]>`
      SELECT "userId" FROM "notify_telegram_links" WHERE "telegramUserId" = ${String(telegramUserId)}
    `);
    const userId = rows?.[0]?.userId;
    return userId ? this.user(userId) : null;
  }

  /** The automatic language of a target, without its `locale` setting or the site fallback. */
  private async recipient(target: LocaleTarget): Promise<string | null> {
    if (target.channel === "telegram" && isPrivateTelegramChat(target.settings.chatId)) {
      return this.telegramUser(String(target.settings.chatId).trim());
    }
    if (target.channel === "email") {
      const recipients = (target.settings.recipients ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
      if (recipients.length === 1 && recipients[0]) return this.userByEmail(recipients[0]);
    }
    return null;
  }

  /** The language `target`'s messages use, or null for the request's own text. */
  async target(target: LocaleTarget, site: () => Promise<string | null> = () => this.site()): Promise<string | null> {
    const explicit = target.settings.locale?.trim();
    if (isLocaleTag(explicit)) return explicit;
    return (await this.recipient(target)) ?? site();
  }

  /**
   * The language of a Telegram chat the notifier wrote to: the `locale` setting
   * of a Telegram target for that chat, the linked account of a private chat, or
   * the site language.
   */
  async telegramChat(chatId: string | number, targets: LocaleTarget[]): Promise<string | null> {
    const id = String(chatId);
    const explicit = targets.find((target) =>
      target.channel === "telegram" && String(target.settings.chatId ?? "").trim() === id && isLocaleTag(target.settings.locale?.trim()));
    if (explicit) return explicit.settings.locale?.trim() ?? null;
    return (isPrivateTelegramChat(id) ? await this.telegramUser(id) : null) ?? this.site();
  }
}
