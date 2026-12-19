import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  codePoints,
  discordChannel,
  fitText,
  ntfyChannel,
  pushoverTargetChannel,
  slackChannel,
  teamsChannel,
  telegramChannel,
  utf8Bytes,
  webhookTargetChannel,
  type Outgoing,
  type TargetChannel,
  type TargetSettings,
} from "./notify-channels";
import { notifyStrings } from "./notify-locale";
import { closedText } from "./notify-telegram";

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
});

const HOOK = "https://203.0.113.10/hook";
const signal = (): AbortSignal => AbortSignal.timeout(1_000);
const sent = (index = 0): Record<string, unknown> => JSON.parse(String(calls[index]?.init.body)) as Record<string, unknown>;
const run = async (channel: TargetChannel, outgoing: Outgoing, settings: TargetSettings): Promise<Record<string, unknown>> => {
  calls = [];
  await channel.send(outgoing, settings, signal());
  return calls[0]?.init.body instanceof URLSearchParams ? Object.fromEntries(calls[0].init.body) : sent();
};

const base: Outgoing = {
  deliveryId: "d-1",
  event: "order.failed",
  severity: "warning",
  title: "Order <42> failed",
  message: "",
  links: [{ label: "Open order", url: "https://app.example.com/runs/42" }],
};
const SETTINGS: Record<string, TargetSettings> = {
  telegram: { chatId: "1", botToken: "t" },
  slack: { webhookUrl: HOOK },
  discord: { webhookUrl: HOOK },
  teams: { webhookUrl: HOOK },
  ntfy: { server: "https://203.0.113.10", topic: "x" },
  pushover: { token: "t", userKey: "u" },
};

describe("fitText", () => {
  const compose = (parts: { title: string; message: string; links: string[]; cut: boolean }): string =>
    [parts.title, parts.message, ...(parts.cut ? ["CUT"] : []), ...parts.links].join("|");

  test("returns the composed parts untouched when they fit", () => {
    const result = fitText({ title: "t", message: "m", links: ["l"], limit: 5, measure: codePoints, compose });
    expect(result).toEqual({ text: "t|m|l", cut: false });
  });

  test("cuts the message only, keeps title and links whole, and says so", () => {
    const result = fitText({ title: "title", message: "x".repeat(100), links: ["https://a.example/run/1"], limit: 50, measure: codePoints, compose });
    expect(result.cut).toBe(true);
    expect(codePoints(result.text)).toBeLessThanOrEqual(50);
    expect(result.text.startsWith("title|x")).toBe(true);
    expect(result.text.endsWith("…|CUT|https://a.example/run/1")).toBe(true);
    // The longest message that fits: one more character would not.
    const longer = compose({ title: "title", message: `${"x".repeat(result.text.split("|")[1]!.length)}…`, links: ["https://a.example/run/1"], cut: true });
    expect(codePoints(longer)).toBeGreaterThan(50);
  });

  test("never splits an emoji and counts bytes when asked", () => {
    const message = "😀".repeat(40);
    const points = fitText({ title: "", message, links: [], limit: 21, measure: codePoints, compose });
    expect(points.text).toMatch(/^\|(😀)+…\|CUT$/u);
    const bytes = fitText({ title: "", message, links: [], limit: 41, measure: utf8Bytes, compose });
    expect(utf8Bytes(bytes.text)).toBeLessThanOrEqual(41);
    expect(bytes.text).not.toContain("�");
    expect(bytes.text).toMatch(/^\|(😀)+…\|CUT$/u);
  });

  test("shortens the title before dropping a link, and drops whole links last", () => {
    const shortTitle = fitText({ title: "T".repeat(60), message: "body", links: ["https://a.example/1"], limit: 40, measure: codePoints, compose });
    expect(shortTitle.text.endsWith("|CUT|https://a.example/1")).toBe(true);
    expect(codePoints(shortTitle.text)).toBeLessThanOrEqual(40);
    const dropped = fitText({ title: "title", message: "body", links: ["https://a.example/1", "https://b.example/2"], limit: 30, measure: codePoints, compose });
    expect(dropped.text).not.toContain("https://b.example");
    expect(dropped.text).not.toMatch(/https:\/\/a\.example\/$/);
    expect(codePoints(dropped.text)).toBeLessThanOrEqual(30);
  });

  test("a message the sender already cut gets the sentence even when it fits", () => {
    const result = fitText({ title: "t", message: "m", links: [], limit: 99, measure: codePoints, compose, truncated: true });
    expect(result).toEqual({ text: "t|m|CUT", cut: true });
  });
});

describe("a text inside the limit is what it was before", () => {
  // What each channel sent before the limit work, written out: the same parts joined the same way.
  const legacy: Record<string, (o: Outgoing) => unknown> = {
    telegram: (o) => `${o.title}\n\n${o.message}`,
    slack: (o) => {
      const esc = (v: string): string => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const links = o.links.map((l) => `<${l.url}|${esc(l.label)}>`);
      return [`*${esc(o.title)}*`, esc(o.message), ...(links.length ? [links.join("  ·  ")] : [])].join("\n");
    },
    discord: (o) => {
      const links = o.links.map((l) => `[${l.label.replaceAll("]", ")")}](${l.url})`);
      return [o.message, ...(links.length ? [links.join("  ·  ")] : [])].join("\n\n");
    },
    teams: (o) => o.message,
    ntfy: (o) => o.message,
    pushover: (o) => [o.message, o.links.slice(1).map((l) => `${l.label}: ${l.url}`).join("\n")].filter(Boolean).join("\n\n"),
  };
  const field: Record<string, (body: Record<string, unknown>) => unknown> = {
    telegram: (b) => b.text,
    slack: (b) => b.text,
    discord: (b) => (b.embeds as Array<{ description: string }>)[0]?.description,
    teams: (b) => {
      const card = (b.attachments as Array<{ content: { body: Array<{ text: string }> } }>)[0]?.content;
      return card?.body[1]?.text;
    },
    ntfy: (b) => b.message,
    pushover: (b) => b.message,
  };
  const channels: Record<string, TargetChannel> = {
    telegram: telegramChannel, slack: slackChannel, discord: discordChannel, teams: teamsChannel, ntfy: ntfyChannel, pushover: pushoverTargetChannel,
  };
  const messages = ["", "short", "A & B < C > D", "한글 알림 본문입니다", "emoji 😀 in the middle", "line one\nline two\n\nline four", `${"word ".repeat(180)}end`];
  const linkSets = [
    [],
    [{ label: "Open order", url: "https://app.example.com/runs/42" }],
    [{ label: "Open", url: "https://app.example.com/a" }, { label: "Refund [x]", url: "https://app.example.com/b", style: "danger" as const }],
  ];

  test("every channel sends byte for byte what it sent, for text, links and escapes within its limit", async () => {
    let compared = 0;
    for (const [name, channel] of Object.entries(channels)) {
      for (const message of messages) {
        for (const links of linkSets) {
          for (const locale of [null, "ko"]) {
            const outgoing: Outgoing = { ...base, message, links, locale };
            const body = await run(channel, outgoing, SETTINGS[name] as TargetSettings);
            expect(field[name]!(body), `${name} ${JSON.stringify(message).slice(0, 30)} ${links.length} ${locale}`).toBe(legacy[name]!(outgoing));
            compared++;
          }
        }
      }
    }
    expect(compared).toBe(6 * messages.length * 3 * 2);
  });

  test("the same holds for the plain-text path of Telegram, for the webhook and for the cut-less fields", async () => {
    const outgoing: Outgoing = { ...base, message: "hello", links: [{ label: "Open", url: "https://app.example.com/a" }] };
    responses.push(new Response(JSON.stringify({ ok: false, description: "Bad Request: BUTTON_URL_INVALID" }), { status: 400 }));
    await telegramChannel.send(outgoing, SETTINGS.telegram as TargetSettings, signal());
    expect(sent(1).text).toBe("Order <42> failed\n\nhello\n\nOpen: https://app.example.com/a");
    const hook = await run(webhookTargetChannel, outgoing, { url: HOOK });
    expect(Object.keys(hook)).not.toContain("truncated");
    expect(hook.message).toBe("hello");
  });
});

describe("a long message", () => {
  const long = `${"x".repeat(5000)}`;
  const link = "https://app.example.com/workflows/runs/0f6c1d62-7a7b-4a1e-9d57-5c1c3a2f9b11";
  const withLink: Outgoing = { ...base, message: long, links: [{ label: "Open run", url: link }] };

  test("Slack keeps the whole link and an entity is not cut in the middle", async () => {
    const text = String((await run(slackChannel, { ...withLink, message: "&".repeat(5000) }, SETTINGS.slack as TargetSettings)).text);
    expect(codePoints(text)).toBeLessThanOrEqual(3000);
    expect(text.endsWith(`<${link}|Open run>`)).toBe(true);
    expect(text).toContain("Cut short here. The rest is behind the link.");
    // Every `&` that is left starts a whole entity.
    expect(text).not.toMatch(/&(?!(amp|lt|gt);)/);
    expect(text).toContain("&amp;&amp;");
  });

  test("Discord and Telegram keep a long link whole", async () => {
    const longLink = `https://app.example.com/${"p".repeat(1500)}`;
    const outgoing: Outgoing = { ...withLink, links: [{ label: "Open", url: longLink }] };
    const embed = ((await run(discordChannel, outgoing, SETTINGS.discord as TargetSettings)).embeds as Array<{ description: string }>)[0]!;
    expect(codePoints(embed.description)).toBeLessThanOrEqual(4096);
    expect(embed.description).toContain(`(${longLink})`);
    expect(embed.description).toContain("Cut short here.");
    // Telegram with its buttons refused: the link goes into the text and stays whole.
    responses.push(new Response(JSON.stringify({ ok: false, description: "Bad Request: BUTTON_URL_INVALID" }), { status: 400 }));
    calls = [];
    await telegramChannel.send(outgoing, SETTINGS.telegram as TargetSettings, signal());
    const text = String(sent(1).text);
    expect(codePoints(text)).toBeLessThanOrEqual(4096);
    expect(text.endsWith(`Open: ${longLink}`)).toBe(true);
    // With buttons the text only points at them.
    const buttons = await run(telegramChannel, outgoing, SETTINGS.telegram as TargetSettings);
    expect(String(buttons.text)).toContain("Cut short here. The rest is behind the link.");
    expect(String(buttons.text)).not.toContain("https://");
    expect(codePoints(String(buttons.text))).toBeLessThanOrEqual(4096);
  });

  test("ntfy counts bytes: Korean text stays within 4096 bytes and an emoji stays whole", async () => {
    for (const message of ["가".repeat(4000), "😀".repeat(2000)]) {
      const text = String((await run(ntfyChannel, { ...withLink, message }, SETTINGS.ntfy as TargetSettings)).message);
      expect(utf8Bytes(text)).toBeLessThanOrEqual(4096);
      expect(text).not.toContain("�");
      expect(text).toContain("Cut short here.");
    }
    // 4000 ASCII characters are well inside 4096 bytes and are not cut.
    expect(String((await run(ntfyChannel, { ...withLink, message: "a".repeat(4000) }, SETTINGS.ntfy as TargetSettings)).message)).toBe("a".repeat(4000));
  });

  test("Teams and Pushover cut with room for the sentence, and Pushover keeps its extra links whole", async () => {
    const card = (await run(teamsChannel, withLink, SETTINGS.teams as TargetSettings)).attachments as Array<{ content: { body: Array<{ text: string }> } }>;
    const teamsText = card[0]!.content.body[1]!.text;
    expect(codePoints(teamsText)).toBeLessThanOrEqual(2000);
    expect(teamsText.endsWith("Cut short here. The rest is behind the link.")).toBe(true);
    const extra = { label: "Refund", url: "https://app.example.com/notify/a/token" };
    const push = await run(pushoverTargetChannel, { ...withLink, links: [...withLink.links, extra] }, SETTINGS.pushover as TargetSettings);
    expect(codePoints(String(push.message))).toBeLessThanOrEqual(1024);
    expect(String(push.message).endsWith(`Refund: ${extra.url}`)).toBe(true);
    expect(String(push.message)).toContain("Cut short here.");
  });

  test("the sentence is in the notice's language and does not point at a link that is not there", async () => {
    const ko = await run(slackChannel, { ...withLink, locale: "ko" }, SETTINGS.slack as TargetSettings);
    expect(String(ko.text)).toContain(notifyStrings("ko").cutShort(true));
    expect(String(ko.text)).toContain("여기서 잘렸습니다.");
    const none = String((await run(slackChannel, { ...withLink, links: [] }, SETTINGS.slack as TargetSettings)).text);
    expect(none).toContain("Cut short here.");
    expect(none).not.toContain("behind the link");
    expect(notifyStrings(null).cutShort(false)).toBe("Cut short here.");
    expect(notifyStrings("ko").cutShort(false)).toBe("여기서 잘렸습니다.");
  });

  test("a request that says truncated gets the sentence once, and the webhook hears of it", async () => {
    const outgoing: Outgoing = { ...base, message: "already short", truncated: true };
    const slack = String((await run(slackChannel, outgoing, SETTINGS.slack as TargetSettings)).text);
    expect(slack.match(/Cut short here\./g)?.length).toBe(1);
    const hook = await run(webhookTargetChannel, outgoing, { url: HOOK });
    expect(hook.truncated).toBe(true);
    expect(hook.message).toBe("already short");
  });

  test("a Telegram message edited after an answer keeps its link and the answer line", () => {
    const link = "Open: https://app.example.com/runs/42";
    const original = `Title\n\n${"y".repeat(4090)}\n\nCut short here.\n\n${link}`;
    const text = closedText(original, "Decided: Approve");
    expect(codePoints(text)).toBeLessThanOrEqual(4096);
    expect(text).toContain(`\n\n${link}\n\nDecided: Approve`);
    expect(closedText("short\n\nOpen: https://a.example/x", "Done")).toBe("short\n\nOpen: https://a.example/x\n\nDone");
  });
});
