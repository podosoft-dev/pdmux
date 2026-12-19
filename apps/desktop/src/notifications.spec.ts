import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "bun:test";
import { DesktopNotifications, REMEMBERED_IDS, TITLE_MAX, readRequest, sameOriginPath, serverPageUrl, type NotificationHandle } from "./notifications.js";

const APP = "http://127.0.0.1:41234";

function harness(supported = true, server: string | null = null): { notifications: DesktopNotifications; made: Array<{ title: string; body: string; click: () => void; shown: boolean; closed: boolean }>; opened: Array<{ id: string; path: string }>; badges: number[]; external: string[] } {
  const external: string[] = [];
  const made: Array<{ title: string; body: string; click: () => void; shown: boolean; closed: boolean }> = [];
  const opened: Array<{ id: string; path: string }> = [];
  const badges: number[] = [];
  const notifications = new DesktopNotifications({
    appUrl: () => APP,
    supported: () => supported,
    factory: ({ title, body }): NotificationHandle => {
      const entry = { title, body, click: (): void => {}, shown: false, closed: false };
      made.push(entry);
      return { on: (_event, listener) => { entry.click = listener; }, show: () => { entry.shown = true; }, close: () => { entry.closed = true; } };
    },
    open: (request) => opened.push(request),
    setBadge: (count) => { badges.push(count); return true; },
    serverOrigin: () => server,
    openExternal: (url) => external.push(url),
  });
  return { notifications, made, opened, badges, external };
}

describe("[TC-PDNOTIFY-019] the desktop's OS notifications", () => {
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

describe("[TC-PDCOORD-182] a notice that was taken back", () => {
  it("can be closed from the page: every call the preload offers has an answer in the main process", () => {
    const named = (files: string[], pattern: RegExp): string[] =>
      files.flatMap((file) => [...readFileSync(new URL(file, import.meta.url), "utf8").matchAll(pattern)].map((match) => match[1]!)).sort();
    const calls = named(["./preload.cts"], /ipcRenderer\.invoke\("([^"]+)"/g);
    const main = readdirSync(new URL(".", import.meta.url)).filter((file) => file.endsWith(".ts") && !file.endsWith(".spec.ts")).map((file) => `./${file}`);
    expect(calls).toContain("pdmux:notifications:close");
    expect(named(main, /ipcMain\.handle\("([^"]+)"/g)).toEqual([...new Set(calls)]);
  });

  it("closes its own notification, and a window that asks late does not put it up again", () => {
    const h = harness();
    const request = { id: "n-1", title: "A note waits for w1", body: "", path: "/terminals" };
    h.notifications.show(request);
    h.notifications.show({ ...request, id: "n-2" });
    expect(h.notifications.close("n-1")).toBe(true);
    expect(h.made.map((entry) => entry.closed)).toEqual([true, false]);
    expect(h.notifications.show(request)).toBe("duplicate");
    expect(h.made).toHaveLength(2);
  });

  it("closes nothing for an id it never showed, or for what is no id", () => {
    const h = harness();
    h.notifications.show({ id: "n-1", title: "t", body: "", path: "/" });
    for (const value of ["n-9", undefined, 3, { id: "n-1" }]) expect(h.notifications.close(value)).toBe(false);
    expect(h.made[0]?.closed).toBe(false);
  });
});

describe("[TC-PDNOTIFY-030] a relayed approval opens the connected server's run page in the browser", () => {
  const SERVER = "https://pdmux.example.test";

  it("opens the server's page for a server notice and keeps a session's notice in the app", () => {
    const h = harness(true, SERVER);
    h.notifications.show({ id: "a1", title: "Approve?", body: "", path: "/workflows/runs/r1", server: true });
    h.notifications.show({ id: "s1", title: "w1", body: "", path: "/terminals" });
    h.made[0]?.click();
    h.made[1]?.click();
    expect(h.external).toEqual([`${SERVER}/workflows/runs/r1`]);
    expect(h.opened).toEqual([{ id: "s1", path: "/terminals" }]);
  });

  it("opens nothing without a server, and refuses a foreign origin or a scheme that is not http", () => {
    const h = harness(true, null);
    h.notifications.show({ id: "a1", title: "Approve?", body: "", path: "/workflows/runs/r1", server: true });
    h.made[0]?.click();
    expect(h.external).toEqual([]);
    expect(h.opened).toEqual([]);
    expect(serverPageUrl("/workflows/runs/r1", SERVER)).toBe(`${SERVER}/workflows/runs/r1`);
    expect(serverPageUrl("//evil.example/x", SERVER)).toBeNull();
    expect(serverPageUrl("https://evil.example/workflows/runs/r1", SERVER)).toBeNull();
    expect(serverPageUrl("/workflows/runs/r1", "file:///etc")).toBeNull();
    expect(serverPageUrl("/workflows/runs/r1", "javascript:alert(1)")).toBeNull();
    // A foreign origin given as a full URL never reaches the browser either.
    expect(h.notifications.show({ id: "a2", title: "t", body: "", path: "https://evil.example/x", server: true })).toBe("invalid");
  });
});
