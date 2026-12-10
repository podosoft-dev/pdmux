import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { isPrivateTelegramChat, NotifyLocales, notifyStrings, pickLocale } from "./notify-locale";

let sql: SQL;
let locales: NotifyLocales;

beforeEach(async () => {
  sql = new SQL("sqlite://:memory:");
  await sql.unsafe(`CREATE TABLE "user" ("id" text PRIMARY KEY, "email" text NOT NULL, "name" text NOT NULL, "locale" text)`);
  await sql.unsafe(`
    INSERT INTO "user" ("id", "email", "name", "locale") VALUES
      ('user-ko', 'ko@example.com', 'Kim', 'ko'),
      ('user-none', 'none@example.com', 'Nobody', NULL)
  `);
  await sql.unsafe(`CREATE TABLE "app_setting" ("key" text PRIMARY KEY, "value" text)`);
  await sql.unsafe(`CREATE TABLE "notify_telegram_links" ("userId" text PRIMARY KEY, "telegramUserId" text NOT NULL)`);
  await sql.unsafe(`INSERT INTO "notify_telegram_links" ("userId", "telegramUserId") VALUES ('user-ko', '1001'), ('user-none', '1002')`);
  locales = new NotifyLocales(sql);
});

afterEach(async () => {
  await sql.close();
});

async function siteLocale(value: string | null): Promise<void> {
  await sql`INSERT INTO "app_setting" ("key", "value") VALUES (${"site.locale"}, ${value})`;
}

const telegram = (chatId: string, locale?: string) => ({ channel: "telegram", settings: { chatId, ...(locale ? { locale } : {}) } });

describe("NotifyLocales.target", () => {
  test("a private Telegram chat linked to an account uses that account's language", async () => {
    await siteLocale("en");
    expect(await locales.target(telegram("1001"))).toBe("ko");
  });

  test("a group chat, or a linked account without a preference, uses the site language", async () => {
    await siteLocale("ja");
    expect(await locales.target(telegram("-1001"))).toBe("ja");
    expect(await locales.target(telegram("1002"))).toBe("ja");
    expect(await locales.target(telegram("1003"))).toBe("ja");
  });

  test("an explicit target locale wins over the linked account and the site", async () => {
    await siteLocale("ja");
    expect(await locales.target(telegram("1001", "en"))).toBe("en");
    expect(await locales.target(telegram("-1001", "ko"))).toBe("ko");
  });

  test("an email to exactly one account uses its language; several recipients use the site's", async () => {
    await siteLocale("en");
    expect(await locales.target({ channel: "email", settings: { recipients: "KO@example.com" } })).toBe("ko");
    expect(await locales.target({ channel: "email", settings: { recipients: "ko@example.com, none@example.com" } })).toBe("en");
  });

  test("without a site language or the tables, the answer is null", async () => {
    expect(await locales.target(telegram("-1001"))).toBeNull();
    await sql.unsafe(`DROP TABLE "notify_telegram_links"`);
    await sql.unsafe(`DROP TABLE "app_setting"`);
    expect(await locales.target(telegram("1001"))).toBeNull();
  });

  test("other channels use the site language", async () => {
    await siteLocale("ko");
    expect(await locales.target({ channel: "slack", settings: {} })).toBe("ko");
  });
});

describe("NotifyLocales.telegramChat", () => {
  test("a target's explicit locale for the chat, then the linked account, then the site", async () => {
    await siteLocale("ja");
    expect(await locales.telegramChat(-1001, [telegram("-1001", "ko")])).toBe("ko");
    expect(await locales.telegramChat(1001, [telegram("-1001", "en")])).toBe("ko");
    expect(await locales.telegramChat(-2002, [])).toBe("ja");
  });
});

describe("pickLocale", () => {
  test("matches the tag, then the language", () => {
    const entries = { ko: "ko", "pt-BR": "pt-BR", en: "en" };
    expect(pickLocale(entries, "ko")).toBe("ko");
    expect(pickLocale(entries, "KO-kr")).toBe("ko");
    expect(pickLocale(entries, "pt")).toBe("pt-BR");
    expect(pickLocale(entries, "fr")).toBeUndefined();
    expect(pickLocale(entries, null)).toBeUndefined();
    expect(pickLocale(undefined, "ko")).toBeUndefined();
  });
});

describe("notifyStrings", () => {
  test("Korean for ko, English otherwise", () => {
    expect(notifyStrings("ko").onTheWeb("승인")).toBe("웹에서 승인");
    expect(notifyStrings("ko-KR").testTitle).toBe("테스트 알림");
    expect(notifyStrings("fr").onTheWeb("Approve")).toBe("Approve on the web");
    expect(notifyStrings(null).decided("Approve", "Ada")).toBe("Decided: Approve by Ada");
  });

  test("every language has every string", () => {
    expect(Object.keys(notifyStrings("ko")).sort()).toEqual(Object.keys(notifyStrings("en")).sort());
    expect(Object.keys(notifyStrings("ko").refused).sort()).toEqual(Object.keys(notifyStrings("en").refused).sort());
  });
});

test("isPrivateTelegramChat", () => {
  expect(isPrivateTelegramChat("700000001")).toBe(true);
  expect(isPrivateTelegramChat(" 42 ")).toBe(true);
  expect(isPrivateTelegramChat("-1001")).toBe(false);
  expect(isPrivateTelegramChat("@channel")).toBe(false);
  expect(isPrivateTelegramChat("")).toBe(false);
});
