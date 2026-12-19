import { describe, expect, it } from "vitest";
import type { PersonalNotice, PersonalNoticePage } from "@pdmux/core";
import { decideNotice, noticeTarget, type NoticeContext } from "../src/lib/notifications/notice-decision";
import { NoticePresenter } from "../src/lib/notifications/notice-presenter";
import { defaultNoticeSettings, parseNoticeSettings, type NoticeSettings } from "../src/lib/notifications/notice-settings";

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
