import { describe, expect, it } from "bun:test";
import { wellFormed } from "../common/text-cut";
import type { NotifyRequest } from "../notify/notify-service";
import { NOTICE_COPY } from "./notice-copy";
import { PdmuxNotices, type PdmuxNotice } from "./pdmux-notices";

const EMOJI = "\u{1F600}";
const LIMIT = 4_000;

/** What the notifier is given for one `workflow.notify`-shaped notice whose message is `message`. */
async function sent(message: string, path: string | null = "/workflows/runs/r1"): Promise<NotifyRequest> {
  const out: NotifyRequest[] = [];
  const notices = new PdmuxNotices(async (request) => { out.push(request); }, () => "https://pdmux.test");
  const text = { title: "t", message };
  await notices.emit({
    event: "workflow.notify", title: "t", message, localized: { en: text, ko: text },
    ...(path ? { path, link: "run" as const } : {}),
  } as unknown as PdmuxNotice);
  const request = out[0];
  if (!request) throw new Error("nothing was sent");
  return request;
}

const length = (text: string | undefined): number => Array.from(text ?? "").length;

describe("[TC-PDNOTIFY-045] a message longer than the limit ends with the sentence that says it was cut", () => {
  it("[TC-PDNOTIFY-045] keeps the front, ends with the sentence in each language and stays inside the limit", async (): Promise<void> => {
    const request = await sent("x".repeat(9_000));
    expect(length(request.message)).toBe(LIMIT);
    expect(request.message?.endsWith(`\n\n${NOTICE_COPY.en.cut.withLink}`)).toBe(true);
    expect(request.message?.startsWith("xxxx")).toBe(true);
    for (const locale of ["en", "ko"] as const) {
      const said = request.localized?.[locale]?.message;
      expect(length(said)).toBe(LIMIT);
      expect(said?.endsWith(`\n\n${NOTICE_COPY[locale].cut.withLink}`)).toBe(true);
    }
    expect(NOTICE_COPY.ko.cut.withLink).not.toBe(NOTICE_COPY.en.cut.withLink);
  });
});

describe("[TC-PDNOTIFY-046] a message inside the limit goes out exactly as it was", () => {
  it("[TC-PDNOTIFY-046] is the same text, character for character, up to the limit itself", async (): Promise<void> => {
    for (const message of ["short", `line one\n\nline two ${EMOJI}`, "y".repeat(LIMIT - 1), "z".repeat(LIMIT)]) {
      const request = await sent(message);
      expect(request.message).toBe(message);
      expect(request.localized?.en?.message).toBe(message);
      expect(request.localized?.ko?.message).toBe(message);
    }
  });
});

describe("[TC-PDNOTIFY-047] a cut notice with a link says that the rest is behind it", () => {
  it("[TC-PDNOTIFY-047] names the link in the sentence, and the link itself is whole", async (): Promise<void> => {
    const request = await sent("x".repeat(LIMIT + 1));
    expect(request.message).toContain("The rest is behind the link.");
    expect(request.localized?.ko?.message?.endsWith(NOTICE_COPY.ko.cut.withLink)).toBe(true);
    expect(request.url).toBe("https://pdmux.test/workflows/runs/r1");
  });
});

describe("[TC-PDNOTIFY-048] a cut notice without a link does not send anybody to one", () => {
  it("[TC-PDNOTIFY-048] says only that it was cut", async (): Promise<void> => {
    const request = await sent("x".repeat(LIMIT + 1), null);
    expect(request.url).toBeUndefined();
    expect(request.message?.endsWith(`\n\n${NOTICE_COPY.en.cut.bare}`)).toBe(true);
    expect(request.message).not.toContain("link");
    expect(request.localized?.ko?.message?.endsWith(`\n\n${NOTICE_COPY.ko.cut.bare}`)).toBe(true);
    expect(request.localized?.ko?.message).not.toContain(NOTICE_COPY.ko.cut.withLink);
  });
});

describe("[TC-PDNOTIFY-056] an emoji at the place of the cut is never split", () => {
  it("[TC-PDNOTIFY-056] cuts before or after the whole emoji, whichever way the room falls", async (): Promise<void> => {
    const sentence = Array.from(`\n\n${NOTICE_COPY.en.cut.withLink}`).length;
    // The emoji is the last character that fits, then the first that does not, then the one after.
    for (const lead of [LIMIT - sentence - 1, LIMIT - sentence, LIMIT - sentence - 2]) {
      const request = await sent(`${"m".repeat(lead)}${EMOJI}${EMOJI}${"t".repeat(100)}`);
      const said = request.message ?? "";
      // A lone surrogate would be written as U+FFFD by `toWellFormed`: the text must already be whole.
      expect(wellFormed(said)).toBe(said);
      expect(length(said)).toBeLessThanOrEqual(LIMIT);
      expect(said.endsWith(NOTICE_COPY.en.cut.withLink)).toBe(true);
      expect(said.replaceAll(EMOJI, "").includes("\ud83d")).toBe(false);
    }
  });
});

describe("[TC-PDNOTIFY-064] what the message says cannot change where the link goes", () => {
  it("[TC-PDNOTIFY-064] sends the link built from the origin and the run's path, with a body that is itself a link", async (): Promise<void> => {
    const body = `https://evil.example/steal ${"x".repeat(LIMIT)} [click](https://evil.example)`;
    const request = await sent(body);
    expect(request.url).toBe("https://pdmux.test/workflows/runs/r1");
    expect(request.urlTitle).toBe(NOTICE_COPY.en.link.run);
  });
});
