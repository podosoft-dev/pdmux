import { afterEach, describe, expect, it, vi } from "vitest";
import type { PersonalNotice, PersonalNoticePage } from "@pdmux/core";
import { decideNotice, noticeTarget, type NoticeContext } from "../src/lib/notifications/notice-decision";
import { NoticePresenter } from "../src/lib/notifications/notice-presenter";
import { defaultNoticeSettings, parseNoticeSettings, type NoticeSettings } from "../src/lib/notifications/notice-settings";
import { closeNotice, presentNotice } from "../src/lib/notifications/notice-sink";

function notice(overrides: Partial<PersonalNotice> = {}): PersonalNotice {
  return {
    id: "n1", kind: "session.waiting", at: "2026-12-13T09:00:00.000Z", hostId: "h1", hostName: "build-1",
    session: { key: "$3", name: "w1", program: "claude" }, url: "/terminals",
    text: { en: { title: "w1 on build-1 is waiting for you", body: "Claude asked." }, ko: { title: "w1 on build-1 (ko)", body: "(ko)" } },
    ...overrides,
  };
}

function context(overrides: Partial<NoticeContext> = {}): NoticeContext {
  return { settings: defaultNoticeSettings(true), locale: "en", inFront: false, onScreen: () => false, seen: new Set(), ...overrides };
}

describe("[TC-PDNOTIFY-021] the presenter's decision", () => {
  it("shows an allowed item in the page's language with its path", () => {
    expect(decideNotice(notice(), context())).toEqual({ show: true, title: "w1 on build-1 is waiting for you", body: "Claude asked.", path: "/terminals" });
    expect(decideNotice(notice(), context({ locale: "ko-KR" }))).toMatchObject({ show: true, title: "w1 on build-1 (ko)" });
  });

  it("follows the device's switches", () => {
    const off: NoticeSettings = { ...defaultNoticeSettings(true), enabled: false };
    expect(decideNotice(notice(), context({ settings: off }))).toEqual({ show: false, reason: "off" });
    const noWaiting: NoticeSettings = { ...defaultNoticeSettings(true), kinds: { ...defaultNoticeSettings(true).kinds, waiting: false } };
    expect(decideNotice(notice(), context({ settings: noWaiting }))).toEqual({ show: false, reason: "kind" });
    expect(decideNotice(notice({ kind: "session.finished" }), context({ settings: noWaiting })).show).toBe(true);
  });

  it("shows a program's bell only when the bell switch is on", () => {
    const bell = notice({ kind: "session.notification", source: "bell" });
    expect(decideNotice(bell, context())).toEqual({ show: false, reason: "bell" });
    expect(decideNotice(bell, context({ settings: { ...defaultNoticeSettings(true), bell: true } })).show).toBe(true);
    expect(decideNotice(notice({ kind: "session.notification", source: "osc9" }), context()).show).toBe(true);
  });

  it("stays quiet when this window is in front with the session's pane on screen, and only then", () => {
    expect(decideNotice(notice(), context({ inFront: true, onScreen: () => true }))).toEqual({ show: false, reason: "in-front" });
    expect(decideNotice(notice(), context({ inFront: false, onScreen: () => true })).show).toBe(true);
    expect(decideNotice(notice(), context({ inFront: true, onScreen: () => false })).show).toBe(true);
    // An approval has no pane: looking at the terminals is not looking at it.
    const approval = notice({ kind: "workflow.approval.requested", hostId: null, hostName: null, session: null, url: "/workflows/runs/r1" });
    expect(decideNotice(approval, context({ inFront: true, onScreen: () => true })).show).toBe(true);
  });

  it("handles an id once", () => {
    expect(decideNotice(notice(), context({ seen: new Set(["n1"]) }))).toEqual({ show: false, reason: "seen" });
  });

  it("defaults: on in the desktop app, off in a browser, the bell off in both", () => {
    expect(defaultNoticeSettings(true)).toEqual({ enabled: true, kinds: { waiting: true, finished: true, note: true, approval: true, program: true }, bell: false });
    expect(defaultNoticeSettings(false).enabled).toBe(false);
    expect(parseNoticeSettings('{"enabled":true,"kinds":{"finished":false},"bell":"x"}', false)).toEqual({
      enabled: true, kinds: { waiting: true, finished: false, note: true, approval: true, program: true }, bell: false,
    });
    expect(parseNoticeSettings("not json", true)).toEqual(defaultNoticeSettings(true));
  });
});

describe("[TC-PDNOTIFY-022] where a click goes", () => {
  const listed = { hostId: "h1", slot: { id: "h1:tmux:$3", hostId: "h1", kind: "attach" as const, session: "w1", backend: "tmux" as const, tmuxId: "$3" } };

  it("opens the listed session by its engine id", () => {
    expect(noticeTarget(notice(), [listed])).toEqual({ kind: "session", slot: listed.slot });
  });

  it("opens a session the list no longer has by its name and id", () => {
    expect(noticeTarget(notice(), [])).toEqual({ kind: "session", slot: { id: "h1:tmux:$3", hostId: "h1", kind: "attach", session: "w1", backend: "tmux", tmuxId: "$3" } });
    const uuid = "0f0e0d0c-0b0a-4000-8000-000000000001";
    expect(noticeTarget(notice({ session: { key: uuid, name: "n" } }), [])).toMatchObject({ slot: { backend: "native", sessionId: uuid } });
  });

  it("opens an approval's run", () => {
    expect(noticeTarget(notice({ kind: "workflow.approval.requested", hostId: null, session: null, url: "/workflows/runs/r1" }), [listed])).toEqual({ kind: "path", path: "/workflows/runs/r1" });
  });
});

describe("[TC-PDNOTIFY-023] the presenter reads from now and shows each item once", () => {
  it("starts from now, then shows what came after, once per id", async () => {
    const pages: PersonalNoticePage[] = [
      { items: [], cursor: "e.1" },
      { items: [notice({ id: "a" }), notice({ id: "b", kind: "session.finished" })], cursor: "e.3" },
      { items: [notice({ id: "b", kind: "session.finished" })], cursor: "e.3" },
    ];
    const asked: (string | null)[] = [];
    const shown: string[] = [];
    let listener: () => void = () => {};
    const presenter = new NoticePresenter({
      read: async (after) => { asked.push(after); return pages.shift() ?? { items: [], cursor: "e.3" }; },
      listen: (next) => { listener = next; return () => {}; },
      settings: () => defaultNoticeSettings(true),
      locale: () => "en",
      inFront: () => false,
      onScreen: () => false,
      show: (item) => { shown.push(item.id); },
      close: () => {},
    });
    await presenter.start();
    expect(shown).toEqual([]);
    // A notice while a read is on the wire reads once more afterwards; the repeat of `b` is not shown again.
    listener();
    await presenter.pull();
    expect(asked).toEqual([null, "e.1", "e.3"]);
    expect(shown).toEqual(["a", "b"]);
    expect(presenter.item("a")?.id).toBe("a");
  });
});

describe("[TC-PDCOORD-182] the notice of a note that waits for an idle session", () => {
  const waits = (overrides: Partial<PersonalNotice> = {}): PersonalNotice => notice({ kind: "note.waiting", ...overrides });
  const slot = { id: "h1:tmux:$3", hostId: "h1", kind: "attach" as const, session: "w1-renamed", backend: "tmux" as const, tmuxId: "$3" };

  afterEach(() => vi.unstubAllGlobals());

  it("has a switch of its own on each device, on with the others", () => {
    expect(decideNotice(waits(), context()).show).toBe(true);
    const off: NoticeSettings = { ...defaultNoticeSettings(true), kinds: { ...defaultNoticeSettings(true).kinds, note: false } };
    expect(decideNotice(waits(), context({ settings: off }))).toEqual({ show: false, reason: "kind" });
    expect(decideNotice(notice(), context({ settings: off })).show).toBe(true);
  });

  it("[TC-PDCOORD-276] opens that session's chat on a click, under the name it has now", () => {
    const target = { hostId: "h1", backend: "tmux", sessionKey: "$3" };
    expect(noticeTarget(waits(), [{ hostId: "h1", slot }])).toEqual({ kind: "chat", target: { ...target, name: "w1-renamed", host: "build-1" } });
    expect(noticeTarget(waits(), [])).toEqual({ kind: "chat", target: { ...target, name: "w1", host: "build-1" } });
  });

  it("[TC-PDCOORD-276] does not tell a note the chat showed this window already", () => {
    expect(decideNotice(waits(), context({ told: () => true }))).toEqual({ show: false, reason: "told" });
    expect(decideNotice(waits(), context({ told: () => false })).show).toBe(true);
  });

  it("never opens the chat of another session that has the name now", () => {
    const other = { ...slot, id: "h1:tmux:$9", tmuxId: "$9", session: "w1" };
    expect(noticeTarget(waits(), [{ hostId: "h1", slot: other }])).toMatchObject({ kind: "chat", target: { sessionKey: "$3" } });
  });

  it("opens the session itself where its notes are on another server, or it has no id", () => {
    expect(noticeTarget(waits(), [{ hostId: "h1", slot, notesElsewhere: true }])).toEqual({ kind: "session", slot });
    expect(noticeTarget(waits({ session: { key: "w1", name: "w1" } }), [])).toMatchObject({ kind: "session", slot: { session: "w1" } });
  });

  /** A presenter over `pages`, with what it showed and closed in order. */
  function presenter(pages: PersonalNoticePage[], close: (id: string) => void = () => {}): { run: NoticePresenter; did: string[] } {
    const did: string[] = [];
    const run = new NoticePresenter({
      read: async () => pages.shift()!,
      listen: () => () => {},
      settings: () => defaultNoticeSettings(true),
      locale: () => "en",
      inFront: () => false,
      onScreen: () => false,
      show: (item) => { did.push(`show ${item.id}`); },
      close: (id) => { did.push(`close ${id}`); close(id); },
    });
    return { run, did };
  }

  it("closes what was taken back, and one that fails does not keep the next", async () => {
    const { run, did } = presenter([
      { items: [], cursor: "e.1" },
      { items: [waits({ id: "a" }), waits({ id: "b" })], cursor: "e.3" },
      { items: [waits({ id: "c" })], cursor: "e.6", withdrawn: ["a", "b"] },
      { items: [], cursor: "e.6" },
    ], (id) => { if (id === "a") throw new Error("gone"); });
    await run.start();
    await run.pull();
    await run.pull();
    await run.pull();
    expect(did).toEqual(["show a", "show b", "show c", "close a", "close b"]);
  });

  it("does not show one that was over before it was read", async () => {
    const { run, did } = presenter([{ items: [], cursor: "e.1" }, { items: [waits({ id: "a" }), waits({ id: "b" })], cursor: "e.4", withdrawn: ["a"] }]);
    await run.start();
    await run.pull();
    expect(did).toEqual(["show b", "close a"]);
  });

  it("closes the browser's notification, and only that one", async () => {
    const made: { tag: string; closed: boolean }[] = [];
    class FakeNotification {
      static permission = "granted";
      onclick: (() => void) | null = null;
      private readonly entry: { tag: string; closed: boolean };
      constructor(_title: string, options: { tag: string }) { this.entry = { tag: options.tag, closed: false }; made.push(this.entry); }
      close(): void { this.entry.closed = true; }
    }
    vi.stubGlobal("window", {});
    vi.stubGlobal("Notification", FakeNotification);
    for (const id of ["a", "b"]) expect(await presentNotice({ id, title: "t", body: "b", path: "/terminals" }, () => {})).toBe(true);
    await closeNotice("a");
    await closeNotice("never-shown");
    expect(made).toEqual([{ tag: "a", closed: true }, { tag: "b", closed: false }]);
  });

  it("asks the desktop app to close its own, and does without in an app that cannot", async () => {
    const closed: string[] = [];
    vi.stubGlobal("window", { pdmuxDesktop: { notifications: { close: async (id: string) => { closed.push(id); } } } });
    await closeNotice("a");
    expect(closed).toEqual(["a"]);
    vi.stubGlobal("window", { pdmuxDesktop: { notifications: {} } });
    await expect(closeNotice("a")).resolves.toBeUndefined();
  });
});
