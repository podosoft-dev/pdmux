import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  assertDeliverableUrl,
  discordChannel,
  isPrivateAddress,
  ntfyChannel,
  pushoverTargetChannel,
  slackChannel,
  teamsChannel,
  telegramChannel,
  webhookSignature,
  webhookTargetChannel,
  type Outgoing,
} from "./notify-channels";

type Call = { url: string; init: RequestInit };

const realFetch = globalThis.fetch;
let calls: Call[];
let responses: Response[];

beforeEach(() => {
  calls = [];
  responses = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return responses.shift() ?? new Response("{}", { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.TELEGRAM_API_URL;
});

const outgoing: Outgoing = {
  deliveryId: "d-1",
  event: "order.failed",
  severity: "critical",
  title: "Order <42> failed",
  message: "Payment declined & retried",
  links: [
    { label: "Open order", url: "https://app.example.com/orders/42" },
    { label: "Refund", url: "https://app.example.com/notify/a/token", style: "danger" },
  ],
};

const signal = (): AbortSignal => AbortSignal.timeout(1_000);
const body = (call: Call | undefined): Record<string, unknown> => JSON.parse(String(call?.init.body)) as Record<string, unknown>;
// A public documentation address: no DNS lookup, and not private.
const HOOK = "https://203.0.113.10/hook";

describe("private addresses", () => {
  test("are recognised for IPv4, IPv6 and IPv4-mapped IPv6", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.198", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) {
      expect(isPrivateAddress(address)).toBe(true);
    }
    for (const address of ["203.0.113.10", "8.8.8.8", "2001:4860:4860::8888"]) {
      expect(isPrivateAddress(address)).toBe(false);
    }
  });

  test("are refused unless their host is allowed", async () => {
    await expect(assertDeliverableUrl("http://192.168.1.5/hook", {})).rejects.toThrow("private address");
    await expect(assertDeliverableUrl("https://hooks.internal/x", {}, async () => ["10.0.0.7"])).rejects.toThrow("private address");
    // A name that resolves to a public and a private address is refused too.
    await expect(assertDeliverableUrl("https://mixed.example/x", {}, async () => ["203.0.113.1", "10.0.0.7"])).rejects.toThrow();
    expect((await assertDeliverableUrl("https://hooks.internal/x", { NOTIFY_PRIVATE_HOSTS: "ntfy.lan, hooks.internal" })).host)
      .toBe("hooks.internal");
    await expect(assertDeliverableUrl("ftp://203.0.113.10/x", {})).rejects.toThrow("invalid URL");
  });
});

describe("telegram", () => {
  test("sends the title, message and links as buttons to the chat and topic", async () => {
    await telegramChannel.send(outgoing, { botToken: "123:abc", chatId: "-100200", topicId: "7" }, signal());
    expect(calls[0]?.url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(body(calls[0])).toEqual({
      chat_id: "-100200",
      message_thread_id: 7,
      text: "Order <42> failed\n\nPayment declined & retried",
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [
        [{ text: "Open order", url: "https://app.example.com/orders/42" }],
        [{ text: "Refund", url: "https://app.example.com/notify/a/token" }],
      ] },
    });
  });

  test("puts the links in the text when Telegram refuses the buttons", async () => {
    process.env.TELEGRAM_API_URL = "http://127.0.0.1:9/telegram/";
    responses.push(new Response(JSON.stringify({ ok: false, description: "Bad Request: BUTTON_URL_INVALID" }), { status: 400 }));
    await telegramChannel.send(outgoing, { botToken: "t", chatId: "1" }, signal());
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:9/telegram/bott/sendMessage",
      "http://127.0.0.1:9/telegram/bott/sendMessage",
    ]);
    expect(body(calls[1]).reply_markup).toBeUndefined();
    expect(body(calls[1]).text).toContain("Refund: https://app.example.com/notify/a/token");
  });

  test("reports Telegram's reason, and only 429 and 5xx as worth retrying", async () => {
    responses.push(new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400 }));
    const refused = await telegramChannel.send({ ...outgoing, links: [] }, { botToken: "t", chatId: "1" }, signal())
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ message: "HTTP 400: Bad Request: chat not found", retryable: false });
    responses.push(new Response("{}", { status: 429 }));
    const limited = await telegramChannel.send({ ...outgoing, links: [] }, { botToken: "t", chatId: "1" }, signal())
      .catch((error: unknown) => error);
    expect(limited).toMatchObject({ retryable: true });
  });
});

describe("webhook services", () => {
  test("slack escapes the text and links with labels", async () => {
    await slackChannel.send(outgoing, { webhookUrl: HOOK }, signal());
    expect(body(calls[0]).text).toBe(
      "*Order &lt;42&gt; failed*\nPayment declined &amp; retried\n<https://app.example.com/orders/42|Open order>  ·  <https://app.example.com/notify/a/token|Refund>",
    );
  });

  test("discord never pings and colours by severity", async () => {
    await discordChannel.send(outgoing, { webhookUrl: HOOK }, signal());
    const sent = body(calls[0]);
    expect(sent.allowed_mentions).toEqual({ parse: [] });
    expect((sent.embeds as Array<{ color: number }>)[0]?.color).toBe(0xef4444);
  });

  test("teams posts an Adaptive Card with open-URL actions", async () => {
    await teamsChannel.send(outgoing, { webhookUrl: HOOK }, signal());
    const attachment = (body(calls[0]).attachments as Array<{ contentType: string; content: Record<string, unknown> }>)[0];
    expect(attachment?.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(attachment?.content.type).toBe("AdaptiveCard");
    expect(attachment?.content.actions).toEqual([
      { type: "Action.OpenUrl", title: "Open order", url: "https://app.example.com/orders/42" },
      { type: "Action.OpenUrl", title: "Refund", url: "https://app.example.com/notify/a/token" },
    ]);
  });

  test("ntfy publishes to the topic with priority, a click target and a token", async () => {
    await ntfyChannel.send(outgoing, { server: "https://203.0.113.20", topic: "ops", token: "tk" }, signal());
    expect(calls[0]?.url).toBe("https://203.0.113.20/");
    expect(new Headers(calls[0]?.init.headers).get("authorization")).toBe("Bearer tk");
    expect(body(calls[0])).toMatchObject({ topic: "ops", priority: 5, click: "https://app.example.com/orders/42" });
  });

  test("the generic webhook is signed over the timestamp and body", async () => {
    await webhookTargetChannel.send(outgoing, { url: HOOK, signingSecret: "shh" }, signal());
    const headers = new Headers(calls[0]?.init.headers);
    const timestamp = headers.get("x-podokit-timestamp") as string;
    expect(headers.get("x-podokit-signature")).toBe(webhookSignature("shh", timestamp, String(calls[0]?.init.body)));
    expect(headers.get("x-podokit-event")).toBe("order.failed");
    expect(body(calls[0])).toMatchObject({ deliveryId: "d-1", severity: "critical" });
  });

  test("a webhook on a private address is refused before anything is sent", async () => {
    await expect(slackChannel.send(outgoing, { webhookUrl: "http://10.0.0.5/hook" }, signal())).rejects.toThrow("private address");
    expect(calls).toEqual([]);
  });
});

describe("pushover", () => {
  test("uses the first link as the URL and lists the rest in the message", async () => {
    await pushoverTargetChannel.send(outgoing, { token: "app", userKey: "user" }, signal());
    const form = new URLSearchParams(String(calls[0]?.init.body));
    expect(form.get("priority")).toBe("1");
    expect(form.get("url")).toBe("https://app.example.com/orders/42");
    expect(form.get("message")).toContain("Refund: https://app.example.com/notify/a/token");
  });
});
