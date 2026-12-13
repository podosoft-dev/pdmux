import { describe, expect, it } from "bun:test";
import type { MuxSession } from "@pdmux/protocol";
import type { NotifyRequest } from "../notify/notify-service";
import { eventMatches } from "../notify/notify-service";
import { fill, NOTICE_COPY, noticeText } from "./notice-copy";
import type { ObservedNotice } from "./notice-subject";
import { PdmuxNotices } from "./pdmux-notices";
import { PERSONAL_FEED_MAX, PersonalFeed, type PersonalNoticeInput } from "./personal-feed";
import { PROGRAM_NOTICES_PER_MINUTE, PROGRAM_TITLE_MAX, plainText, readProgramNotices } from "./program-notices";
import { SessionNotices } from "./session-notices";

const T0 = Date.parse("2026-12-13T09:00:00Z");
const HOST = { id: "h1", label: "build-1", organizationId: "org-a" };

function input(overrides: Partial<PersonalNoticeInput> = {}): PersonalNoticeInput {
  return {
    kind: "session.waiting", hostId: "h1", hostName: "build-1", session: { key: "$1", name: "w1" }, url: "/terminals",
    text: { en: { title: "t", body: "b" }, ko: { title: "t", body: "b" } },
    ...overrides,
  };
}

function session(name: string, tmuxId: string, state?: string, since?: number): MuxSession {
  return {
    name, tmuxId, attached: 0, windows: 1,
    ...(state ? { activity: { state, source: "hook", profile: "claude", program: "claude", ...(since !== undefined ? { since } : {}) } } : {}),
  };
}

/** The real sender with the real feed, and what reached the notifier and the observers. */
function wired(now: () => number): { feed: PersonalFeed; sent: NotifyRequest[]; observed: ObservedNotice[]; detector: SessionNotices; delivered: string[] } {
  const feed = new PersonalFeed({ now, epoch: "e1" });
  const delivered: string[] = [];
  feed.addChannel({ deliver: (scope) => { delivered.push(scope); } });
  const sent: NotifyRequest[] = [];
  const notices = new PdmuxNotices(async (request) => { sent.push(request); }, () => "https://pdmux.example");
  notices.setFeed(feed);
  const observed: ObservedNotice[] = [];
  notices.observe((notice) => observed.push(notice));
  return { feed, sent, observed, delivered, detector: new SessionNotices(notices, { usagePct: 0, now }) };
}

describe("[TC-PDNOTIFY-013] the personal feed", () => {
  it("starts a client from now: no cursor and a foreign cursor give no items and the current cursor", () => {
    const feed = new PersonalFeed({ now: () => T0, epoch: "e1" });
    feed.add("org-a", input());
    expect(feed.page("org-a")).toEqual({ items: [], cursor: "e1.1" });
    // A cursor from before an API restart (another epoch), or a malformed one, is the same as none.
    expect(feed.page("org-a", "e0.0")).toEqual({ items: [], cursor: "e1.1" });
    expect(feed.page("org-a", "e1.99")).toEqual({ items: [], cursor: "e1.1" });
    expect(feed.page("org-a", "junk")).toEqual({ items: [], cursor: "e1.1" });
  });

  it("returns the items after a cursor, oldest first", () => {
    const feed = new PersonalFeed({ now: () => T0, epoch: "e1" });
    const { cursor } = feed.page("org-a");
    const first = feed.add("org-a", input({ session: { key: "$1", name: "one" } }));
    const second = feed.add("org-a", input({ session: { key: "$2", name: "two" } }));
    const page = feed.page("org-a", cursor);
    expect(page.items.map((item) => item.id)).toEqual([first!.id, second!.id]);
    expect(page.cursor).toBe("e1.2");
    expect(feed.page("org-a", page.cursor).items).toEqual([]);
    expect(first?.at).toBe(new Date(T0).toISOString());
  });

  it("keeps the newest 200 and nothing older than a day", () => {
    let now = T0;
    const feed = new PersonalFeed({ now: () => now, epoch: "e1" });
    for (let index = 0; index < PERSONAL_FEED_MAX + 5; index += 1) feed.add("org-a", input({ session: { key: `$${index}`, name: `s${index}` } }));
    const all = feed.page("org-a", "e1.0").items;
    expect(all).toHaveLength(PERSONAL_FEED_MAX);
    expect(all[0]?.session?.name).toBe("s5");
    now += 24 * 60 * 60_000 + 1;
    feed.add("org-a", input({ session: { key: "$x", name: "late" } }));
    expect(feed.page("org-a", "e1.0").items.map((item) => item.session?.name)).toEqual(["late"]);
  });

  it("gives another organization nothing", () => {
    const feed = new PersonalFeed({ now: () => T0, epoch: "e1" });
    feed.add("org-a", input());
    expect(feed.page("org-b", "e1.0").items).toEqual([]);
    expect(feed.page("org-a", "e1.0").items).toHaveLength(1);
  });

  it("keeps one item per id, so a relayed item that arrives twice is shown once", () => {
    const feed = new PersonalFeed({ now: () => T0, epoch: "e1" });
    expect(feed.add("org-a", input({ id: "same" }))).not.toBeNull();
    expect(feed.add("org-a", input({ id: "same" }))).toBeNull();
    expect(feed.page("org-a", "e1.0").items).toHaveLength(1);
  });

  it("hands each new item to every delivery channel, with its scope only", () => {
    const { feed, delivered } = wired(() => T0);
    feed.add("org-a", input());
    expect(delivered).toEqual(["org-a"]);
  });
});

describe("[TC-PDNOTIFY-014] personal-only kinds stay out of the operator notifier", () => {
  it("sends session.finished to the feed only: a saved session.* rule gets nothing new", async () => {
    let now = T0;
    const { feed, sent, observed, detector } = wired(() => now);
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], []);
    now += 1_000;
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "busy")], []);
    now += 15_000;
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], []);
    const items = feed.page("org-a", "e1.0").items;
    expect(items.map((item) => item.kind)).toEqual(["session.finished"]);
    expect(items[0]).toMatchObject({ hostId: "h1", hostName: "build-1", session: { key: "$1", name: "w1", program: "claude" }, url: "/terminals" });
    expect(items[0]?.text.en.title).toBe("w1 on build-1 finished");
    expect(items[0]?.text.ko.title).toBe(fill(NOTICE_COPY.ko.session.finished.title, { host: "build-1", session: "w1" }));
    expect(sent.filter((request) => eventMatches("session.*", request.event))).toEqual([]);
    expect(observed).toEqual([]);
  });

  it("sends session.notification to the feed only", async () => {
    const { feed, sent, observed, detector } = wired(() => T0);
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], [], [{ session: "$1", at: T0, source: "osc9", title: "Build done" }]);
    expect(feed.page("org-a", "e1.0").items.map((item) => item.kind)).toEqual(["session.notification"]);
    expect(sent).toEqual([]);
    expect(observed).toEqual([]);
  });

  it("sends session.waiting to both the notifier and the feed", async () => {
    const { feed, sent, detector } = wired(() => T0);
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "busy")], []);
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "waiting", Math.floor(T0 / 1000))], []);
    expect(sent.map((request) => request.event)).toEqual(["session.waiting"]);
    expect(feed.page("org-a", "e1.0").items.map((item) => item.kind)).toEqual(["session.waiting"]);
  });

  it("works without an operator notifier, as on the desktop runtime", async () => {
    const feed = new PersonalFeed({ now: () => T0, epoch: "e1" });
    const notices = new PdmuxNotices(null);
    notices.setFeed(feed);
    const detector = new SessionNotices(notices, { usagePct: 0, now: () => T0 });
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "busy")], []);
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "waiting", Math.floor(T0 / 1000))], []);
    expect(feed.page("org-a", "e1.0").items.map((item) => item.kind)).toEqual(["session.waiting"]);
  });

  it("puts an approval in its fleet's feed and nowhere else", async () => {
    const feed = new PersonalFeed({ now: () => T0, epoch: "e1" });
    const notices = new PdmuxNotices(async () => undefined);
    notices.setFeed(feed);
    await notices.emit({
      event: "workflow.approval.requested", ...noticeText(() => ({ title: "Deploy: Ship?", message: "m" })),
      path: "/workflows/runs/r1", personal: { organizationId: "org-a", hostId: null, hostName: null, session: null },
    });
    expect(feed.page("org-a", "e1.0").items[0]).toMatchObject({ kind: "workflow.approval.requested", url: "/workflows/runs/r1", session: null });
    expect(feed.page("org-b", "e1.0").items).toEqual([]);
  });
});

describe("[TC-PDNOTIFY-015] program-raised notices", () => {
  it("reads the heartbeat defensively and keeps at most 16", () => {
    const notices = readProgramNotices([
      { session: "$1", at: T0, source: "bell" },
      { session: "", at: T0, source: "bell" },
      { session: "$1", at: 1.5, source: "bell" },
      { session: "$1", at: T0, source: "x".repeat(17) },
      { session: "$1", at: T0, source: "osc9", title: 3 },
      "junk",
      ...Array.from({ length: 20 }, () => ({ session: "$1", at: T0, source: "some-new-source" })),
    ]);
    expect(notices[0]).toEqual({ session: "$1", at: T0, source: "bell" });
    expect(notices).toHaveLength(1 + 10);
    expect(readProgramNotices(undefined)).toEqual([]);
    expect(readProgramNotices({})).toEqual([]);
  });

  it("strips control characters and caps the text", () => {
    expect(plainText("a\u001b[31mred\u0007‮ evil\nline", 120)).toBe("a [31mred evil line");
    expect(plainText("x".repeat(500), 400)).toHaveLength(400);
    expect(plainText(42, 10)).toBe("");
    // Caps count code points, as the protocol's do: an emoji outside the BMP is one, never cut in half.
    expect([...plainText("😀".repeat(130), PROGRAM_TITLE_MAX)]).toHaveLength(120);
    expect(plainText("😀".repeat(130), PROGRAM_TITLE_MAX)).toBe("😀".repeat(120));
  });

  it("shows the program's words in both languages, the session name for an empty title, a sentence for a bell", async () => {
    const { feed, detector } = wired(() => T0);
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], [], [
      { session: "$1", at: T0, source: "osc777", title: "<b>Done</b>", body: "All 12 tests passed" },
      { session: "$1", at: T0 + 1, source: "osc9", body: "only a body" },
      { session: "$1", at: T0 + 2, source: "bell" },
    ]);
    const [titled, bodyOnly, bell] = feed.page("org-a", "e1.0").items;
    expect(titled?.text).toEqual({ en: { title: "<b>Done</b>", body: "All 12 tests passed" }, ko: { title: "<b>Done</b>", body: "All 12 tests passed" } });
    expect(titled?.source).toBe("osc777");
    expect(bodyOnly?.text.en).toEqual({ title: "w1", body: "only a body" });
    expect(bell?.source).toBe("bell");
    expect(bell?.text.en).toEqual({ title: "w1", body: "A program in the session w1 on build-1 rang the bell." });
    // The Korean catalog sentence, not the English one.
    expect(bell?.text.ko.body).toBe(fill(NOTICE_COPY.ko.session.notification.bell, { host: "build-1", session: "w1" }));
    expect(bell?.text.ko.body).not.toBe(bell?.text.en.body);
  });

  it("[TC-PDNOTIFY-028] keeps a notice whose session already left the beat: the name last known, else the host's name", async () => {
    const { feed, detector } = wired(() => T0);
    // "make; notify; exit": the session was in the last beat and is gone from this one.
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "busy")], [], []);
    await detector.noteHeartbeat(HOST, [], [], [
      { session: "$1", at: T0, source: "osc9", body: "build done" },
      { session: "$9", at: T0 + 1, source: "bell" },
    ]);
    const [ended, unknown] = feed.page("org-a", "e1.0").items;
    expect(ended?.text.en).toEqual({ title: "w1", body: "build done" });
    expect(ended?.session).toMatchObject({ key: "$1", name: "w1" });
    expect(unknown?.text.en).toEqual({ title: "build-1", body: "A program in a session on build-1 that has since ended rang the bell." });
    expect(unknown?.text.ko.body).toBe(fill(NOTICE_COPY.ko.session.notification.bellEnded, { host: "build-1" }));
    expect(unknown?.session).toBeNull();
  });

  it("drops a repeat of one already shown", async () => {
    const { feed, detector } = wired(() => T0);
    const notice = { session: "$1", at: T0, source: "osc9", title: "Done" };
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], [], [notice]);
    // At least once: the agent may send the same notice again on the next beat.
    await detector.noteHeartbeat(HOST, [], [], [notice]);
    expect(feed.page("org-a", "e1.0").items).toHaveLength(1);
  });

  it("caps one session at 30 a minute and counts what it dropped", async () => {
    let now = T0;
    const { feed, detector } = wired(() => now);
    const flood = Array.from({ length: 16 }, (_, index) => ({ session: "$1", at: T0 + index, source: "bell" }));
    for (let beat = 0; beat < 3; beat += 1) {
      await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], [], flood.map((notice) => ({ ...notice, at: notice.at + beat * 100 })));
    }
    expect(feed.page("org-a", "e1.0").items).toHaveLength(PROGRAM_NOTICES_PER_MINUTE);
    expect(detector.programNoticesDropped).toBe(48 - PROGRAM_NOTICES_PER_MINUTE);
    now += 60_000;
    await detector.noteHeartbeat(HOST, [session("w1", "$1", "idle")], [], [{ session: "$1", at: now, source: "bell" }]);
    expect(feed.page("org-a", "e1.0").items).toHaveLength(PROGRAM_NOTICES_PER_MINUTE + 1);
  });
});
