import { describe, expect, it } from "bun:test";
import { DesktopNotifications, REMEMBERED_IDS, TITLE_MAX, readRequest, sameOriginPath, type NotificationHandle } from "./notifications.js";

const APP = "http://127.0.0.1:41234";

function harness(supported = true): { notifications: DesktopNotifications; made: Array<{ title: string; body: string; click: () => void; shown: boolean }>; opened: Array<{ id: string; path: string }>; badges: number[] } {
  const made: Array<{ title: string; body: string; click: () => void; shown: boolean }> = [];
  const opened: Array<{ id: string; path: string }> = [];
  const badges: number[] = [];
  const notifications = new DesktopNotifications({
    appUrl: () => APP,
    supported: () => supported,
    factory: ({ title, body }): NotificationHandle => {
      const entry = { title, body, click: (): void => {}, shown: false };
      made.push(entry);
      return { on: (_event, listener) => { entry.click = listener; }, show: () => { entry.shown = true; } };
    },
    open: (request) => opened.push(request),
    setBadge: (count) => { badges.push(count); return true; },
  });
  return { notifications, made, opened, badges };
}

describe("[TC-NEW-D9] the desktop's OS notifications", () => {
  it("shows one notification per id, however many windows ask", () => {
    const h = harness();
    const request = { id: "n-1", title: "w1 on build-1 is waiting for you", body: "Claude asked a question.", path: "/terminals" };
    expect(h.notifications.show(request)).toBe("shown");
    expect(h.notifications.show(request)).toBe("duplicate");
    expect(h.made).toHaveLength(1);
    expect(h.made[0]).toMatchObject({ title: request.title, body: request.body, shown: true });
  });

  it("remembers the last 200 ids", () => {
    const h = harness();
    for (let index = 0; index <= REMEMBERED_IDS; index += 1) h.notifications.show({ id: `n${index}`, title: "t", body: "", path: "/" });
    expect(h.notifications.show({ id: "n0", title: "t", body: "", path: "/" })).toBe("shown");
    expect(h.notifications.show({ id: `n${REMEMBERED_IDS}`, title: "t", body: "", path: "/" })).toBe("duplicate");
  });

  it("opens the app at the notice's path on a click", () => {
    const h = harness();
    h.notifications.show({ id: "n-1", title: "t", body: "b", path: "/workflows/runs/r1" });
    h.made[0]?.click();
    expect(h.opened).toEqual([{ id: "n-1", path: "/workflows/runs/r1" }]);
  });

  it("refuses a path that leaves the app, a bad id and missing text", () => {
    for (const path of ["https://evil.example/", "//evil.example/x", "/\\evil", "terminals", "", "javascript:alert(1)"]) {
      expect(sameOriginPath(path, APP)).toBeNull();
    }
    expect(sameOriginPath("/terminals?x=1", APP)).toBe("/terminals?x=1");
    const h = harness();
    expect(h.notifications.show({ id: "../x", title: "t", body: "", path: "/" })).toBe("invalid");
    expect(h.notifications.show({ id: "ok", title: 3, body: "", path: "/" })).toBe("invalid");
    expect(h.notifications.show({ id: "ok", title: "t", body: "", path: "https://evil.example/" })).toBe("invalid");
    expect(h.made).toHaveLength(0);
  });

  it("caps the text and strips control characters", () => {
    const request = readRequest({ id: "n", title: `a\u001b[1m${"x".repeat(500)}`, body: "b", path: "/" }, APP);
    expect(request?.title).toHaveLength(TITLE_MAX);
    expect(request?.title.startsWith("a [1m")).toBe(true);
  });

  it("says when the platform cannot show notifications and shows none", () => {
    const h = harness(false);
    expect(h.notifications.status()).toEqual({ supported: false });
    expect(h.notifications.show({ id: "n", title: "t", body: "", path: "/" })).toBe("unsupported");
    expect(h.made).toHaveLength(0);
  });

  it("sets the badge to a whole count only", () => {
    const h = harness();
    expect(h.notifications.badge(3)).toBe(true);
    expect(h.notifications.badge(-1)).toBe(false);
    expect(h.notifications.badge(1.5)).toBe(false);
    expect(h.notifications.badge("2")).toBe(false);
    expect(h.badges).toEqual([3]);
  });
});
