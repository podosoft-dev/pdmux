import { describe, expect, it } from "bun:test";
import { wellFormed } from "../common/text-cut";
import type { NotifyRequest } from "../notify/notify-service";
import { noticeDedupeKey, PdmuxNotices, type PdmuxNotice } from "./pdmux-notices";
import { PersonalFeed } from "./personal-feed";

const EMOJI = "\u{1F600}";
/** Whole characters only: no lone surrogate, which PostgreSQL's jsonb refuses. */
const whole = (text: string): boolean => wellFormed(text) === text;

describe("[TC-PDNOTIFY-044] a notice cut to its limit never ends inside a character", () => {
  it("cuts the title, the localized titles and the dedupe key by code point, with an emoji at the cut", async (): Promise<void> => {
    // 249 letters and then an emoji: the 250th character is the emoji, which a cut by UTF-16 unit would split.
    const title = `${"a".repeat(249)}${EMOJI}tail`;
    const key = `${"k".repeat(199)}${EMOJI}tail`;
    const sent: NotifyRequest[] = [];
    const notices = new PdmuxNotices(async (request) => { sent.push(request); }, () => "https://pdmux.test");
    await notices.emit({
      event: "host.offline", title, message: "m",
      localized: { en: { title, message: "m" }, ko: { title, message: "m" } },
      dedupeKey: key,
    } as unknown as PdmuxNotice);
    const request = sent[0];
    if (!request) throw new Error("nothing was sent");
    for (const said of [request.title, ...Object.values(request.localized ?? {}).map((words) => words.title)]) {
      expect(whole(said)).toBe(true);
      expect(Array.from(said ?? "")).toHaveLength(250);
      expect(said?.endsWith(EMOJI)).toBe(true);
    }
    expect(whole(request.dedupeKey ?? "")).toBe(true);
    expect(request.dedupeKey?.endsWith(EMOJI)).toBe(true);
    expect(noticeDedupeKey(key)).toBe(request.dedupeKey ?? "");
  });

  it("[TC-PDNOTIFY-044] sends a notice whose title, message, key and button labels hold a NUL or a lone surrogate cleaned, and a message cut by code point", async (): Promise<void> => {
    const bad = "a\u0000b\ud800c";
    const sent: NotifyRequest[] = [];
    const notices = new PdmuxNotices(async (request) => { sent.push(request); }, () => "https://pdmux.test");
    // 3,999 letters and then an emoji: a cut by UTF-16 unit at 4,000 would split it.
    const message = `${"m".repeat(3_999)}${EMOJI}tail`;
    await notices.emit({
      event: "host.offline", title: bad, message: bad,
      localized: { en: { title: bad, message }, ko: { title: bad, message: bad } },
      dedupeKey: bad,
      actions: [{ handler: "h.go", label: bad, labels: { en: bad, ko: bad } }],
    } as unknown as PdmuxNotice);
    const request = sent[0];
    if (!request) throw new Error("nothing was sent");
    const texts = [request.title, request.message, request.dedupeKey, request.actions?.[0]?.label, ...Object.values(request.localized ?? {}).flatMap((words) => [words.title, words.message])];
    for (const said of texts) expect(whole(said ?? "")).toBe(true);
    // A message over the limit ends with the sentence that says it was cut (`notice-cut.spec.ts`); the front is cut by code point.
    expect(request.localized?.en?.message ? Array.from(request.localized.en.message) : []).toHaveLength(4_000);
    expect(request.localized?.en?.message?.endsWith("Cut short here.")).toBe(true);
    expect(whole(JSON.stringify(request.actions))).toBe(true);
  });

  it("cuts the title of a personal feed item the same way", (): void => {
    const feed = new PersonalFeed({ epoch: "e1" });
    const title = `${"a".repeat(249)}${EMOJI}tail`;
    const notices = new PdmuxNotices(null);
    notices.setFeed(feed);
    void notices.emit({
      event: "session.waiting", title, message: "m",
      localized: { en: { title, message: "m" }, ko: { title, message: "m" } },
      personal: { organizationId: "org-1", hostId: "h1", hostName: "a", session: { key: "$1", name: "w" } },
      path: "/terminals",
    } as unknown as PdmuxNotice);
    const items = feed.page("org-1", "e1.0").items as unknown as { text: { en: { title: string } } }[];
    const said = items[0]?.text.en.title ?? "";
    expect(whole(said)).toBe(true);
    expect(said.endsWith(EMOJI)).toBe(true);
  });
});
