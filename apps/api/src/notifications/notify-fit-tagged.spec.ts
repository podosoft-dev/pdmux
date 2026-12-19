import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { codePoints, TARGET_CHANNELS, utf8Bytes, type Outgoing, type TargetSettings } from "../notify/notify-channels";
import { notifyStrings } from "../notify/notify-locale";

// Every test sends through the channel registry the notifier dispatches with (`TARGET_CHANNELS`), given an
// `Outgoing` shaped the way the notifier builds one for a delivery. Only `fetch` is faked, and the fake answers the
// way each service does: it refuses, cuts or turns into an attachment what is over the service's limit, and it
// refuses text that is not well-formed (a lone surrogate, or the replacement character one turns into).

const EMOJI = "\u{1F600}";
// Three Hangul syllables: one code point and three UTF-8 bytes each.
const HANGUL = "가나다";
const UNIT = Array.from(`${HANGUL}${EMOJI}ab&<> `);
/** `points` code points of Hangul, emoji, ASCII and the characters Slack escapes; `shift` moves where each one falls. */
const mixed = (points: number, shift = 0): string =>
  Array.from({ length: points }, (_, index) => UNIT[(index + shift) % UNIT.length]).join("");

const RUN = "https://pdmux.example.com/workflows/runs/0f6c1d62-7a7b-4a1e-9d57-5c1c3a2f9b11";
// A link of more than 1,800 characters.
const LONG_RUN = `${RUN}?trace=${"9f".repeat(900)}`;
// Telegram refuses a button that points at localhost; the link then goes into the text.
const LOCAL_RUN = `http://localhost:5001/workflows/runs/${"a1".repeat(700)}`;

type Service = "telegram" | "slack" | "discord" | "teams" | "ntfy" | "pushover" | "webhook";
type Delivered = { service: Service; body: Record<string, unknown>; raw: string; status: number };

const HOST = "https://203.0.113.10";
const NTFY = "https://203.0.113.11";
const SETTINGS: Record<Service, TargetSettings> = {
  telegram: { chatId: "1", botToken: "t" },
  slack: { webhookUrl: `${HOST}/slack` },
  discord: { webhookUrl: `${HOST}/discord` },
  teams: { webhookUrl: `${HOST}/teams` },
  ntfy: { server: NTFY, topic: "builds" },
  pushover: { token: "t", userKey: "u" },
  webhook: { url: `${HOST}/hook` },
};

const realFetch = globalThis.fetch;
let delivered: Delivered[];
/** What a service accepted but did not show as sent: Slack cutting the text, ntfy making it an attachment. */
let degraded: string[];

const broken = (text: string): boolean => /[\uD800-\uDFFF]/u.test(text) || text.includes("�");
const json = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function serviceOf(url: string, body: unknown): Service {
  if (body instanceof URLSearchParams) return "pushover";
  if (url.includes("/sendMessage")) return "telegram";
  if (url.startsWith(NTFY)) return "ntfy";
  const path = new URL(url).pathname.slice(1);
  if (path === "slack" || path === "discord" || path === "teams") return path;
  return "webhook";
}

/** What each service shows as the notice's text. */
function shown(service: Service, body: Record<string, unknown>): string {
  if (service === "discord") return String((body.embeds as Array<{ description: string }>)[0]?.description);
  if (service === "teams") {
    return String((body.attachments as Array<{ content: { body: Array<{ text: string }> } }>)[0]?.content.body[1]?.text);
  }
  if (service === "ntfy" || service === "pushover" || service === "webhook") return String(body.message);
  return String(body.text);
}

/** The answer of the real service, for the limits each one documents. */
function answer(service: Service, body: Record<string, unknown>, raw: string): Response {
  const text = shown(service, body);
  if (broken(text) || broken(String(body.title ?? ""))) return json(400, { ok: false, description: "Bad Request: strings must be encoded in UTF-8" });
  switch (service) {
    case "telegram": {
      if (codePoints(text) > 4_096) return json(400, { ok: false, error_code: 400, description: "Bad Request: message is too long" });
      const markup = body.reply_markup as { inline_keyboard?: Array<Array<{ url?: string }>> } | undefined;
      const buttons = (markup?.inline_keyboard ?? []).flat();
      if (buttons.some((button) => button.url !== undefined && new URL(button.url).hostname === "localhost")) {
        return json(400, { ok: false, error_code: 400, description: "Bad Request: BUTTON_URL_INVALID" });
      }
      return json(200, { ok: true, result: { message_id: 1 } });
    }
    case "slack":
      // A `text` past 40,000 characters is cut by Slack itself.
      if (codePoints(text) > 40_000) degraded.push("slack cut the text");
      return new Response("ok", { status: 200 });
    case "discord":
      if (codePoints(text) > 4_096) return json(400, { embeds: ["0"] });
      return new Response(null, { status: 204 });
    case "teams":
      // A Workflows webhook takes a payload of up to 28 KB.
      if (utf8Bytes(raw) > 28 * 1024) return json(413, { error: "payload too large" });
      return json(202, {});
    case "ntfy":
      if (utf8Bytes(text) > 4_096) {
        degraded.push("ntfy made the message an attachment");
        return json(200, { id: "1", attachment: { name: "attachment.txt" } });
      }
      return json(200, { id: "1" });
    case "pushover":
      if (codePoints(text) > 1_024) return json(400, { status: 0, errors: ["message cannot be longer than 1024 characters"] });
      return json(200, { status: 1 });
    case "webhook":
      return new Response(null, { status: 204 });
  }
}

beforeEach(() => {
  delivered = [];
  degraded = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const form = init?.body instanceof URLSearchParams ? init.body : undefined;
    const raw = form ? form.toString() : String(init?.body ?? "");
    const body = form ? Object.fromEntries(form) : (JSON.parse(raw) as Record<string, unknown>);
    const service = serviceOf(url, init?.body);
    const response = answer(service, body, raw);
    delivered.push({ service, body, raw, status: response.status });
    return response;
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const outgoing = (over: Partial<Outgoing>): Outgoing => ({
  deliveryId: "d-1",
  event: "workflow.notify",
  severity: "warning",
  title: "Nightly build failed",
  message: "",
  links: [{ label: "Open run", url: RUN }],
  locale: null,
  ...over,
});

/** Sends one notice the way a delivery does; it throws when the service refused it. */
async function send(service: Service, notice: Outgoing): Promise<Delivered[]> {
  delivered = [];
  degraded = [];
  await TARGET_CHANNELS[service].send(notice, SETTINGS[service], AbortSignal.timeout(5_000));
  expect(degraded).toEqual([]);
  return delivered;
}

const lastShown = (calls: Delivered[]): string => {
  const call = calls[calls.length - 1];
  if (!call) throw new Error("nothing was sent");
  return shown(call.service, call.body);
};
const count = (text: string, part: string): number => text.split(part).length - 1;
/** A cut message is the original's front, ended by an ellipsis. */
const expectFront = (kept: string, original: string): void => {
  expect(kept.endsWith("…")).toBe(true);
  expect(original.startsWith(kept.slice(0, -1))).toBe(true);
};
const unescapeSlack = (text: string): string => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");

describe("[TC-PDNOTIFY-049] Slack keeps the run link whole however long the message is", () => {
  it("[TC-PDNOTIFY-049] ends with the whole link inside 3,000 characters for every length around and past the limit", async (): Promise<void> => {
    for (const link of [RUN, LONG_RUN]) {
      for (const points of [2_900, 2_990, 3_000, 3_001, 3_100, 6_000, 50_000]) {
        const message = mixed(points, points % UNIT.length);
        const text = lastShown(await send("slack", outgoing({ message, links: [{ label: "Open run", url: link }] })));
        expect(codePoints(text)).toBeLessThanOrEqual(3_000);
        expect(text.endsWith(`<${link}|Open run>`)).toBe(true);
        expect(count(text, link)).toBe(1);
        expect(text).toContain(notifyStrings(null).cutShort(true));
      }
    }
  });
});

describe("[TC-PDNOTIFY-050] Slack measures after escaping, so an escape is never cut in half", () => {
  it("[TC-PDNOTIFY-050] keeps every &amp; &lt; &gt; whole and stays inside 3,000 characters", async (): Promise<void> => {
    const messages = [
      // The cut falls on each place inside an entity in turn.
      ...[0, 1, 2, 3, 4].map((shift) => `${"x".repeat(shift)}${"&<>".repeat(2_000)}`),
      // Fits before escaping (2,900 characters), not after (14,500).
      "&".repeat(2_900),
      // The escapes sit right where the limit falls.
      `${"a".repeat(2_960)}&<>&<>&<>&<>`,
    ];
    for (const message of messages) {
      const text = lastShown(await send("slack", outgoing({ message })));
      expect(codePoints(text)).toBeLessThanOrEqual(3_000);
      expect(text).not.toMatch(/&(?!(?:amp|lt|gt);)/);
      expect(text.endsWith(`<${RUN}|Open run>`)).toBe(true);
      // Title, message, sentence and links are lines; the message line unescaped is the original's front.
      expectFront(unescapeSlack(text.split("\n")[1] ?? ""), message);
    }
  });
});

describe("[TC-PDNOTIFY-051] Discord keeps a long run link whole", () => {
  it("[TC-PDNOTIFY-051] ends the description with the whole link inside 4,096 characters", async (): Promise<void> => {
    const longest = `${RUN}?trace=${"9f".repeat(1_900)}`;
    for (const link of [LONG_RUN, longest]) {
      for (const message of [mixed(6_000), mixed(4_096, 3), HANGUL.repeat(2_000)]) {
        const text = lastShown(await send("discord", outgoing({ message, links: [{ label: "Open run", url: link }] })));
        expect(codePoints(text)).toBeLessThanOrEqual(4_096);
        expect(text.endsWith(`[Open run](${link})`)).toBe(true);
        expect(count(text, link)).toBe(1);
        expectFront(text.split("\n\n")[0] ?? "", message);
      }
    }
  });
});

describe("[TC-PDNOTIFY-052] Telegram keeps the link whole when it refuses the button and the link goes into the text", () => {
  it("[TC-PDNOTIFY-052] sends again with the whole link as the last line inside 4,096 characters", async (): Promise<void> => {
    for (const message of [mixed(6_000), mixed(4_090, 3), HANGUL.repeat(3_000), EMOJI.repeat(4_100)]) {
      const calls = await send("telegram", outgoing({ message, links: [{ label: "Open run", url: LOCAL_RUN }] }));
      expect(calls.map((call) => call.status)).toEqual([400, 200]);
      const text = lastShown(calls);
      expect(calls[1]?.body.reply_markup).toBeUndefined();
      expect(codePoints(text)).toBeLessThanOrEqual(4_096);
      expect(text.endsWith(`\n\nOpen run: ${LOCAL_RUN}`)).toBe(true);
      expect(count(text, LOCAL_RUN)).toBe(1);
      expect(text).toContain(notifyStrings(null).cutShort(true));
    }
  });
});

describe("[TC-PDNOTIFY-053] Telegram keeps the link whole when the title is long", () => {
  it("[TC-PDNOTIFY-053] shortens the title, not the link, in the text and on the button", async (): Promise<void> => {
    const title = mixed(6_000, 2);
    for (const message of ["The build stopped at step 7.", mixed(5_000)]) {
      const refused = await send("telegram", outgoing({ title, message, links: [{ label: "Open run", url: LOCAL_RUN }] }));
      const text = lastShown(refused);
      expect(codePoints(text)).toBeLessThanOrEqual(4_096);
      expect(text.endsWith(`\n\nOpen run: ${LOCAL_RUN}`)).toBe(true);
      expect(count(text, LOCAL_RUN)).toBe(1);
      expectFront(text.split("\n\n")[0] ?? "", title);

      const buttons = await send("telegram", outgoing({ title, message, links: [{ label: "Open run", url: RUN }] }));
      expect(buttons.map((call) => call.status)).toEqual([200]);
      expect(codePoints(lastShown(buttons))).toBeLessThanOrEqual(4_096);
      const markup = buttons[0]?.body.reply_markup as { inline_keyboard: Array<Array<{ url?: string }>> };
      expect(markup.inline_keyboard.flat().map((button) => button.url)).toEqual([RUN]);
    }
  });
});

describe("[TC-PDNOTIFY-054] ntfy counts the message in bytes", () => {
  it("[TC-PDNOTIFY-054] keeps Hangul and emoji within 4,096 bytes, whole, and never becomes an attachment", async (): Promise<void> => {
    const messages = [
      "가".repeat(4_000),
      EMOJI.repeat(2_000),
      // The byte limit falls on each byte of a four-byte emoji in turn.
      ...[0, 1, 2, 3].map((shift) => `${"a".repeat(shift)}${EMOJI.repeat(1_100)}`),
      mixed(4_096, 5),
    ];
    for (const message of messages) {
      const text = lastShown(await send("ntfy", outgoing({ message })));
      expect(utf8Bytes(text)).toBeLessThanOrEqual(4_096);
      expect(broken(text)).toBe(false);
      expect(text.endsWith(`\n\n${notifyStrings(null).cutShort(true)}`)).toBe(true);
      expectFront(text.split("\n\n")[0] ?? "", message);
    }
    // 4,000 ASCII characters are 4,000 bytes: sent whole.
    expect(lastShown(await send("ntfy", outgoing({ message: "a".repeat(4_000) })))).toBe("a".repeat(4_000));
  });
});

describe("[TC-PDNOTIFY-055] Teams and Pushover leave room for the cut sentence", () => {
  it("[TC-PDNOTIFY-055] ends with the sentence (Pushover: then its extra links) inside the limit, in each language", async (): Promise<void> => {
    const refund = { label: "Refund", url: "https://pdmux.example.com/notify/a/0f6c1d62" };
    for (const locale of [null, "ko"]) {
      const sentence = notifyStrings(locale).cutShort(true);
      for (const message of [mixed(5_000, 1), EMOJI.repeat(3_000), `${"a".repeat(1_990)}${EMOJI.repeat(20)}`]) {
        const card = lastShown(await send("teams", outgoing({ message, locale })));
        expect(codePoints(card)).toBeLessThanOrEqual(2_000);
        expect(card.endsWith(`\n\n${sentence}`)).toBe(true);
        expectFront(card.split("\n\n")[0] ?? "", message);

        const push = lastShown(await send("pushover", outgoing({ message, locale, links: [{ label: "Open run", url: RUN }, refund] })));
        expect(codePoints(push)).toBeLessThanOrEqual(1_024);
        expect(push.endsWith(`\n\n${sentence}\n\nRefund: ${refund.url}`)).toBe(true);
        expect(count(push, sentence)).toBe(1);
        expectFront(push.split("\n\n")[0] ?? "", message);
      }
    }
  });
});

describe("[TC-PDNOTIFY-057] a channel told the message was cut says so once", () => {
  it("[TC-PDNOTIFY-057] adds the sentence once whether or not the channel cuts again", async (): Promise<void> => {
    const channels = ["telegram", "slack", "discord", "teams", "ntfy", "pushover"] as const;
    let checked = 0;
    for (const channel of channels) {
      for (const locale of [null, "ko"]) {
        const sentence = notifyStrings(locale).cutShort(false);
        for (const message of ["The front of a longer text…", mixed(9_000)]) {
          const text = lastShown(await send(channel, outgoing({ message, locale, truncated: true })));
          expect(count(text, sentence), `${channel} ${locale} ${codePoints(message)}`).toBe(1);
          checked++;
        }
      }
    }
    expect(checked).toBe(channels.length * 2 * 2);
  });
});

describe("[TC-PDNOTIFY-058] the webhook payload has truncated only when the message was cut", () => {
  it("[TC-PDNOTIFY-058] leaves the field out unless the notice says it was cut, and passes the text through", async (): Promise<void> => {
    const long = mixed(9_000);
    for (const notice of [outgoing({ message: long }), outgoing({ message: "short", truncated: false })]) {
      const [call] = await send("webhook", notice);
      expect(Object.keys(call?.body ?? {})).not.toContain("truncated");
      expect(call?.raw).not.toContain("truncated");
      expect(call?.body.message).toBe(notice.message);
    }
    const [cut] = await send("webhook", outgoing({ message: "The front of a longer text…", truncated: true }));
    expect(cut?.body.truncated).toBe(true);
    expect(count(cut?.raw ?? "", "\"truncated\"")).toBe(1);
    expect(cut?.body.message).toBe("The front of a longer text…");
  });
});
